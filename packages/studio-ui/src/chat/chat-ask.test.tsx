// A tool call that waits for a person is decided in Chat (UX audit chat-1): while an ordinary agent's reply waits on a
// tool approval, Chat shows that ask as the decision card (Approve, Reject with a reason) above the composer, never only
// "Wait for the answer or stop it". The ask is the shown run's own: the URL's run (a waiting-list row links to it), else
// the reply the transcript ends at (the chat view's leaf), never another run's in its place, nor the thread's active run
// on another branch (chat-view-ask.test.tsx renders that case); one decided here is not offered again while the change
// stream has yet to say so. The waiting list's row opens this same Chat, so it now leads to that run's decision too.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { decisionLink } from "../interrupts/WaitingBadge.js";
import { parseRoute } from "../router/routes.js";
import { ChatAsk, pendingAsk } from "./ChatAsk.js";

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (file: string) => readFileSync(path.join(src, file), "utf8");

const ask = (id: string, threadId: string | null, status: StudioInterrupt["status"] = "pending", runId = "run_1"): StudioInterrupt => ({
  id, runId, threadId, entryId: "support", workflowId: "support", kind: "tool", nodeId: "agent", label: "issue_refund", key: "c1",
  checkpointId: "cp", reason: "destructive", input: { orderId: "A-1001", amount: 89 }, answerSchema: null, breakpoint: null,
  tool: { toolName: "issue_refund", callId: "c1", inputSchema: null, tag: "destructive", risk: null }, decisions: ["approve", "reject"], status,
  createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null, resolution: null
});

const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
const wrap = (node: React.ReactElement) => renderToStaticMarkup(<ConnectionProvider connection={connection}>{node}</ConnectionProvider>);

describe("a pending ask in Chat", () => {
  it("is the run's first open decision: never another thread's, nor one decided here that the stream still lists", () => {
    const mine = ask("i1", "thread_1");
    const later = ask("i2", "thread_1");
    const other = ask("i0", "thread_2");
    expect(pendingAsk([other, mine, later], {}, "thread_1", "run_1", null)).toBe(mine);
    expect(pendingAsk([other], {}, "thread_1", "run_1", null)).toBeUndefined();
    expect(pendingAsk([mine, later], {}, undefined, "run_1", "run_1")).toBeUndefined();
    expect(pendingAsk([ask("i3", null)], {}, "thread_1", "run_1", null)).toBeUndefined();
    // Decided here: the store records the answer before the stream takes it off the list; the run's next ask is offered.
    expect(pendingAsk([mine, later], { i1: ask("i1", "thread_1", "resolved") }, "thread_1", "run_1", null)).toBe(later);
    expect(pendingAsk([mine], { i1: ask("i1", "thread_1", "resolved") }, "thread_1", "run_1", null)).toBeUndefined();
  });

  it("is the linked run's when two runs of one thread wait: B's waiting-list row offers B without A being decided first", () => {
    const a = ask("iA", "thread_1", "pending", "run_A");
    const b = ask("iB", "thread_1", "pending", "run_B");
    const route = parseRoute(decisionLink(b));
    expect(route).toMatchObject({ kind: "thread", threadId: "thread_1", runId: "run_B", tab: "decision" });
    const linked = route.kind === "thread" ? route.runId : undefined;
    // The other run passed is A; the link still names B, so B is the ask, with A untouched.
    expect(pendingAsk([a, b], {}, "thread_1", linked, "run_A")).toBe(b);
    // With no run in the URL, the ask of the run passed in its place (Chat passes the reply it shows, its view's leaf).
    expect(pendingAsk([a, b], {}, "thread_1", undefined, "run_A")).toBe(a);
    expect(pendingAsk([a, b], {}, "thread_1", undefined, null)).toBeUndefined();
    // A run shown with nothing waiting offers no other run's ask in its place, nor once its own ask is decided here.
    expect(pendingAsk([a, b], {}, "thread_1", "run_C", "run_A")).toBeUndefined();
    expect(pendingAsk([a, b], { iB: ask("iB", "thread_1", "resolved", "run_B") }, "thread_1", "run_B", "run_A")).toBeUndefined();
  });

  it("is the decision card: who asks for which tool, its arguments, Approve as the one filled button and Reject", () => {
    const html = wrap(<ChatAsk ask={ask("i1", "thread_1")} agent="Support" />);
    expect(html).toContain('class="chat-decision"');
    expect(html).toContain('data-testid="decision"');
    expect(html).toContain("Support wants to run issue_refund");
    expect(html).toContain('data-testid="tool-arguments"');
    expect(html).toContain('data-testid="tool-edit"');
    expect(html).toContain('data-testid="decision-approve"');
    expect(html).toContain('data-testid="decision-reject"');
    expect(html.match(/data-variant="primary"/g)).toHaveLength(1);
  });

  it("is shown by Chat for an ordinary agent, for the URL's run else the reply shown (never the active run), in a wide window, beside the composer", () => {
    const view = read("chat/ChatView.tsx");
    expect(view).toMatch(/pendingAsk\([^)]*threadId, route\.runId, /);
    expect(view).not.toMatch(/pendingAsk\([^)]*activeRunId/);
    expect(view).toMatch(/\{ask !== undefined && <ChatAsk /);
    expect(view).not.toMatch(/readOnly/);
  });
});
