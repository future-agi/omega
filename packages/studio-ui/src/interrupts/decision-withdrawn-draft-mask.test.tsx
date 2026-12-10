// A withdrawn question's card shows what the person had typed and not sent; that draft is masked by the rules the sent
// answer's echo uses (credential shapes, the word after a credential's name), so a key typed into a reason and never sent
// is not shown on the card in the clear. Real forms on the Node lifecycle host type the draft; the card renders statically.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost, change } from "../presets/actions.test-helpers.js";
import { DecisionCard } from "./DecisionCard.js";
import { ApprovalForm, WaitForm } from "./DecisionForms.js";
import { clearAllDrafts } from "./kept-drafts.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const at = "2026-11-22T10:00:00.000Z";
const approval: StudioInterrupt = {
  id: "refund", runId: "run-a", threadId: "t", entryId: "approval-pair", workflowId: "approval-pair", kind: "approval", nodeId: "refund", label: "refund",
  key: "refund", checkpointId: "cp", reason: "Needs a person.", input: null, answerSchema: null, breakpoint: null, tool: null, decisions: ["approve", "reject"],
  status: "pending", createdAt: at, updatedAt: at, expiresAt: null, resolution: null
};

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; clearAllDrafts(); });

const wait: StudioInterrupt = { ...approval, id: "plan", kind: "wait", nodeId: "plan", label: "plan", key: "plan", decisions: ["answer"] };

/** The withdrawn card's markup after `typed` was typed as the approval's reason (or the wait's raw answer) and never sent. */
const withdrawnCard = (typed: string, asked: StudioInterrupt = approval): string => {
  host = new ActionHost(() => asked.kind === "wait"
    ? <WaitForm interrupt={asked} busy={false} problems={new Map()} decide={() => undefined} />
    : <ApprovalForm interrupt={asked} busy={false} problems={new Map()} decide={() => undefined} />);
  change(host, asked.kind === "wait" ? "answer-raw" : "decision-reason", typed);
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  return renderToStaticMarkup(
    <ConnectionProvider connection={connection}>
      <DecisionCard interrupt={{ ...asked, status: "withdrawn" }} asker="Refund" view={undefined} title={(nodeId) => nodeId} onDecided={() => undefined}
        onSelectNode={() => undefined} canOpenRecord={false} turnStatus="failed" />
    </ConnectionProvider>
  );
};
const keptDraft = (html: string): string => /<p[^>]*data-testid="decision-kept-draft"[^>]*>([\s\S]*?)<\/p>/.exec(html)?.[1] ?? "";

describe("a withdrawn question's unsent draft", () => {
  it("A-WITHDRAWN-QUESTION-DRAFT-IS-MASKED: a credential typed into the draft shows as [redacted], never in the clear", () => {
    const html = withdrawnCard("my api_key=sk-live-4f9QwErTy7uIoPaS and the password is hunter2");
    const kept = keptDraft(html);
    expect(kept).toContain("What you had typed, not sent:");
    expect(kept).toContain("api_key=[redacted]");
    expect(kept).toContain("password is [redacted]");
    expect(html).not.toContain("sk-live-4f9QwErTy7uIoPaS");
    expect(html).not.toContain("4f9QwErTy7uIoPaS");
    expect(html).not.toContain("hunter2");
    // Quoted once, as the sent echo is: no doubled quotation marks.
    expect(kept).not.toMatch(/““|””/);
  });

  it("A-WITHDRAWN-QUESTION-JSON-DRAFT-IS-MASKED-BY-KEY: a raw JSON answer typed and not sent hides the value of a credential's key, as its sent echo does", () => {
    const html = withdrawnCard('{"password": "hunter2", "db": {"api_key": "abc123xyz"}, "plan": "weekly"}', wait);
    // The markup escapes a quotation mark as &quot;.
    const kept = keptDraft(html).replaceAll("&quot;", '"');
    expect(kept).toContain('"password":"[redacted]"');
    expect(kept).toContain('"api_key":"[redacted]"');
    expect(kept).toContain('"plan":"weekly"');
    expect(html).not.toContain("hunter2");
    expect(html).not.toContain("abc123xyz");
  });

  it("A-WITHDRAWN-QUESTION-ORDINARY-DRAFT-IS-SHOWN-AS-TYPED (guard): a draft with no credential in it is shown as typed, quoted once", () => {
    const kept = keptDraft(withdrawnCard("Fine for a repeat customer, refund 500 tokens per call"));
    expect(kept).toContain("What you had typed, not sent: “Fine for a repeat customer, refund 500 tokens per call”");
    expect(kept).not.toContain("[redacted]");
  });
});
