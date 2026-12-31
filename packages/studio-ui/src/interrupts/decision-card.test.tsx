// The decision card's words (STUDIO-10X §6.8): "What led here" quotes the step before as recorded (never paraphrased);
// a decided card folds to one line from the decision's own record; while the entry's file does not load, an approval's
// or a wait's card says when its buttons come back instead of offering them; the waiting composer's one button is Stop;
// the run line carries the page's status only on the selected turn.
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioInterrupt, StudioRunView } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ComposerBar } from "../input/ComposerBar.js";
import { isRunStoppable } from "../run/status.js";
import { RunLineView } from "../story/RunLineView.js";
import { alsoWaiting, cancelledNote, turnAnswer } from "../story/TurnView.js";
import { DecisionCard, decidedWords, elsewhereWords, withdrawnWords } from "./DecisionCard.js";
import { decisionBackWords } from "./decision-words.js";
import { ledHere, quoteOf } from "./led-here.js";

const interrupt: StudioInterrupt = {
  id: "i1", runId: "r", threadId: "t", entryId: "support", workflowId: "support", kind: "tool", nodeId: "reply", label: "issue_refund", key: "c1",
  checkpointId: "cp", reason: "destructive", input: { orderId: "A-1001", amount: 89, reason: "lost" }, answerSchema: null, breakpoint: null,
  tool: { toolName: "issue_refund", callId: "c1", inputSchema: null, tag: "destructive", risk: null }, decisions: ["approve", "reject"], status: "resolved",
  createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:04.000Z", expiresAt: null,
  resolution: { decision: "approve", reason: null, answer: null, edits: { orderId: "A-1001", amount: 50, reason: "lost" }, actor: "local", resolvedAt: "2026-10-17T10:00:04.000Z", receiptId: "rc" }
};

describe("decision card words", () => {
  it("folds a decision to one line: who, the tool, when, and what was edited", () => {
    const words = decidedWords(interrupt, interrupt.resolution!);
    expect(words.startsWith("Approved by you · issue_refund · ")).toBe(true);
    expect(words.endsWith(" · amount edited")).toBe(true);
    expect(decidedWords(interrupt, { decision: "reject", reason: "wrong amount", answer: null, actor: "local", resolvedAt: "2026-10-17T10:00:04.000Z", receiptId: "rc" }).startsWith("Rejected by you · issue_refund")).toBe(true);
  });

  it("says who decided in another window from the record (this machine's person is you), never a guess", () => {
    expect(elsewhereWords({ ...interrupt.resolution!, decision: "reject" })).toBe("Decided by you in another window: Rejected");
    expect(elsewhereWords({ ...interrupt.resolution!, actor: "ci-bot" })).toBe("Decided by ci-bot in another window: Approved");
  });

  it("keeps the reason on the folded line, of an approval and of a rejection, wherever it was decided", () => {
    const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
    const folded = (decision: "approve" | "reject", reason: string | null) => renderToStaticMarkup(
      <ConnectionProvider connection={connection}>
        <DecisionCard interrupt={{ ...interrupt, status: "resolved", resolution: { ...interrupt.resolution!, decision, reason } }} asker="Refund" view={undefined}
          title={(nodeId) => nodeId} onDecided={() => undefined} onSelectNode={() => undefined} canOpenRecord={false} turnStatus="succeeded" />
      </ConnectionProvider>);
    expect(folded("approve", "The parcel was late.")).toContain("“The parcel was late.”");
    expect(folded("reject", "Not without the receipt.")).toContain("“Not without the receipt.”");
    expect(folded("approve", null)).not.toContain("decided-reason");
  });

  it("quotes the output of the step that ran before the one that asks", () => {
    const view = { steps: [
      { nodeId: "input", kind: "input", status: "succeeded", output: { message: "My order A-1001 never arrived" } },
      { nodeId: "lookup", kind: "tool", status: "succeeded", output: {}, toolResult: { content: { found: true, orderId: "A-1001" } } },
      { nodeId: "draft", kind: "agent", status: "succeeded", output: { agentId: "draft-reply", content: '{"route":"refund","reason":"A-1001 is lost"}' } },
      { nodeId: "reply", kind: "agent", status: "waiting" }
    ] } as unknown as StudioRunView;
    // Fields carry their own quotation marks, so the card does not quote them again (no `“…””`); a text is quoted once.
    expect(ledHere(view, "reply")).toMatchObject({ nodeId: "draft", step: 2, quote: "route “refund” · reason “A-1001 is lost”", marked: true });
    expect(ledHere(view, "lookup")).toMatchObject({ nodeId: "input", step: 0, quote: "My order A-1001 never arrived", marked: false });
    expect(quoteOf("")).toBe("");
  });

  it("says when an approval's or a wait's buttons come back while the entry's file does not load, in the cause card's words", () => {
    expect(decisionBackWords("approval", "support-tools.ts")).toBe("Approve and Reject come back as soon as support-tools.ts loads.");
    expect(decisionBackWords("wait", "support-tools.ts")).toBe("Send answer comes back as soon as support-tools.ts loads.");
  });

  it("a wait's card keeps its question and offers no answer while the entry's file does not load; a tool call's card keeps its buttons", () => {
    const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
    const wrap = (node: ReactElement) => renderToStaticMarkup(<ConnectionProvider connection={connection}>{node}</ConnectionProvider>);
    const view = { steps: [
      { nodeId: "input", kind: "input", status: "succeeded", output: { message: "Refund order A-1001" } },
      { nodeId: "ask", kind: "wait", status: "waiting" }
    ] } as unknown as StudioRunView;
    const wait: StudioInterrupt = {
      ...interrupt, id: "i2", kind: "wait", nodeId: "ask", label: "Which amount?", reason: "Which amount should be refunded?", input: null, tool: null,
      decisions: ["answer"], status: "pending", resolution: null
    };
    const card = (item: StudioInterrupt, blockedFile: string | undefined) => wrap(
      <DecisionCard interrupt={item} asker="Ask the amount" view={view} title={(nodeId) => nodeId} onDecided={() => undefined}
        onSelectNode={() => undefined} canOpenRecord={false} blockedFile={blockedFile} />
    );
    // While the file loads: its answer box and Send answer, with ⌘↵.
    const open = card(wait, undefined);
    expect(open).toContain('data-testid="answer-raw"');
    expect(open).toContain('data-testid="decision-answer"');
    expect(open).toContain('class="decision-keys quiet"');
    // While it does not load: the question, why it asks and what led here stay; no answer box, Send answer or keys, and
    // one quiet line says when it comes back.
    const blocked = card(wait, "support-tools.ts");
    expect(blocked).toContain("Ask the amount needs an answer");
    expect(blocked).toContain('data-testid="decision-why"');
    expect(blocked).toContain('data-testid="decision-led"');
    expect(blocked).not.toMatch(/data-testid="(wait-form|answer-raw|decision-answer)"/);
    expect(blocked).not.toContain('class="decision-keys');
    expect(blocked).toContain('data-testid="decision-comes-back">Send answer comes back as soon as support-tools.ts loads.</p>');
    // A tool call that waits is decided by the attempt that waits for it: its card keeps its form and buttons either way.
    const tool = card({ ...interrupt, status: "pending", resolution: null }, "support-tools.ts");
    expect(tool).toContain('data-testid="tool-arguments"');
    expect(tool).toContain('data-testid="decision-approve"');
    expect(tool).toContain('data-testid="decision-reject"');
    expect(tool).toContain('class="decision-keys quiet"');
    expect(tool).not.toContain('data-testid="decision-comes-back"');
  });
});

describe("the story's quiet parts", () => {
  it("names a second waiting decision once: its step, then what it is about only when that says more", () => {
    expect(alsoWaiting("Refund", "Refund")).toBe("Refund");
    expect(alsoWaiting("Refund", "refund")).toBe("Refund");
    expect(alsoWaiting("Refund", null)).toBe("Refund");
    expect(alsoWaiting("Reply", "issue_refund")).toBe("Reply · issue_refund");
  });

  it("shows the answer only once the run record read says Done, never the output so far (a draft's routing fields)", () => {
    const during = { status: "running", output: { route: "note", reason: "The order A-1001 is lost in transit." } } as unknown as StudioRunView;
    const done = { status: "succeeded", output: { content: "Your order A-1001 was marked lost." } } as unknown as StudioRunView;
    expect(turnAnswer("succeeded", during)).toBeUndefined();
    expect(turnAnswer("succeeded", undefined)).toBeUndefined();
    expect(turnAnswer("running", done)).toBeUndefined();
    expect(turnAnswer("succeeded", done)).toBeDefined();
  });

  it("says how many steps a cancelled turn finished, in words", () => {
    expect(cancelledNote(0)).toBe("Cancelled before a step finished.");
    expect(cancelledNote(1)).toBe("Cancelled after 1 step.");
    expect(cancelledNote(3)).toBe("Cancelled after 3 steps.");
  });

  it("lets ⌘. stop a paused turn as the pause bar's Stop does, and nothing that has ended", () => {
    expect((["running", "starting", "paused"] as const).every(isRunStoppable)).toBe(true);
    expect((["waiting", "interrupted", "succeeded", "failed", "cancelled"] as const).some(isRunStoppable)).toBe(false);
    const html = renderToStaticMarkup(<ComposerBar agent="Support" phase={{ kind: "paused", before: undefined }} onCancel={() => undefined} onContinue={() => undefined} busy={false} problem={undefined} />);
    expect(html).toContain('title="Stop this turn (⌘.)"');
  });

  it("says what the waiting composer waits for, with Stop as its one button and no key", () => {
    const html = renderToStaticMarkup(<ComposerBar agent="Support" phase={{ kind: "waiting" }} onCancel={() => undefined} onContinue={() => undefined} busy={false} problem={undefined} />);
    expect(html).toContain("Support is waiting for your decision above.");
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain('data-testid="run-stop"');
    expect(html).toContain('title="Stop this turn"');
    expect(html).not.toContain("⌘");
    expect(html).not.toContain('data-variant="primary"');
  });

  it("offers Continue as the one filled button when paused or interrupted", () => {
    for (const phase of [{ kind: "paused", before: "Write the reply" }, { kind: "interrupted", during: "Draft reply", cause: undefined }] as const) {
      const html = renderToStaticMarkup(<ComposerBar agent="Support" phase={phase} onCancel={() => undefined} onContinue={() => undefined} busy={false} problem={undefined} />);
      expect(html.match(/data-variant="primary"/g)?.length).toBe(1);
      expect(html).toContain("Continue");
    }
  });

  it("says why a turn was interrupted only when the page can tell: a reload is never 'omega dev stopped'", () => {
    const said = (cause: "reload" | "crash" | "stopped" | undefined, during: string | undefined) => renderToStaticMarkup(
      <ComposerBar agent="Support" phase={{ kind: "interrupted", during, cause }} onCancel={() => undefined} onContinue={() => undefined} busy={false} problem={undefined} />
    ).replace(/<[^>]+>/g, "");
    expect(said("reload", "Assist")).toContain("Interrupted: your code reloaded during Assist. Every finished step is kept.");
    expect(said("crash", "Assist")).toContain("Interrupted: the worker running your code exited during Assist. Every finished step is kept.");
    expect(said("stopped", "Assist")).toContain("Interrupted: omega dev stopped or reloaded your code during Assist. Every finished step is kept.");
    expect(said(undefined, "Assist")).toContain("Interrupted during Assist. Every finished step is kept.");
    expect(said("reload", undefined)).toContain("Interrupted: your code reloaded during this turn.");
    expect(said("reload", "Assist")).not.toContain("omega dev");
  });

  it("a decision withdrawn when its turn stopped says Nothing to decide while it is stopped, and reads as history once it went on", () => {
    const at = "2026-10-17T07:31:00.000Z";
    const time = new Date(Date.parse(at)).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    expect(withdrawnWords(at, "interrupted", false)).toBe(`Nothing to decide: this turn stopped at ${time}.`);
    expect(withdrawnWords(at, "cancelled", false)).toBe(`Nothing to decide: this turn was stopped before it finished, at ${time}.`);
    expect(withdrawnWords(at, "failed", false)).toBe(`Nothing to decide: this turn failed at ${time}.`);
    // Continued: the turn asks again just below, so this line is history, never "Nothing to decide" above a live card.
    for (const status of ["waiting", "running", "starting", "paused", "succeeded"] as const) {
      expect(withdrawnWords(at, status, true)).toBe(`Withdrawn when the turn stopped at ${time}, then asked again.`);
      expect(withdrawnWords(at, status, false)).toBe(`Withdrawn when the turn stopped at ${time}.`);
    }
    // Asked again and later cancelled: still history (the second question says the cancel).
    expect(withdrawnWords(at, "cancelled", true)).toBe(`Withdrawn when the turn stopped at ${time}, then asked again.`);
    // Continued, never asked again, then cancelled: the cancel's own time, not this decision's.
    const later = "2026-10-17T07:40:00.000Z";
    const laterTime = new Date(Date.parse(later)).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    expect(withdrawnWords(at, "cancelled", false, later)).toBe(`Nothing to decide: this turn was stopped before it finished, at ${laterTime}.`);
  });

  it("puts the page's status on the selected turn's run line only, with icon, word and numbers", () => {
    const line = { status: "succeeded" as const, word: "Done", parts: ["2.2 s run · 4.1 s waiting for you", "2 model calls", "$—"], costHint: "No price for x on this machine." };
    const selected = renderToStaticMarkup(<RunLineView line={line} selected />);
    expect(selected).toContain('data-testid="run-status"');
    expect(selected).toContain('data-testid="run-line"');
    expect(selected).toContain('data-status="succeeded"');
    expect(selected).toContain('title="No price for x on this machine."');
    expect(renderToStaticMarkup(<RunLineView line={line} selected={false} />)).toContain('data-testid="turn-status"');
  });
});
