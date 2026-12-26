// A decision lifted from an embedded child (a subworkflow or map step's own wait) names both steps, "Parent › child",
// in the DECISION panel (its asks line and its choice between pending decisions) and in the waiting list, with the
// same live controls as any other decision. Real panel and badge hooks on the Node lifecycle host; the interrupt list
// and the decision request are stubbed.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioInterrupt, StudioInterruptResolveRequest } from "@omega/studio-protocol/client";
import { ActionHost, click } from "../presets/actions.test-helpers.js";
import { decidedWords } from "./DecisionCard.js";
import { DecisionPanel } from "./DecisionPanel.js";
import { alsoWaiting } from "../story/TurnView.js";
import { childStepName } from "./decision-words.js";
import { WaitingBadge } from "./WaitingBadge.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection, gate: connection.gate, epoch: connection.epoch }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: {}, runs: {} } }), useWaiting: () => ({ pending, decisions: pending, known: Object.fromEntries(pending.map((item) => [item.id, item])),
  record: () => undefined }) }));
vi.mock("../run/PanelFrame.js", () => ({ PanelFrame: ({ children }: { children: unknown }) => createElement("aside", {}, children as never) }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listInterrupts: () => Promise.resolve({ interrupts: [], pending: 0, lastEventId: null }),
  resolveInterrupt: (_api: StudioClient, id: string, request: StudioInterruptResolveRequest, options: unknown) => {
    sent.push({ id, request, options });
    return new Promise(() => undefined);
  }
}));

let connection: {
  api: StudioClient; epoch: number; gate: { kind: "ready" }; report: () => void; subscribe(listener: () => void): () => void;
  subscribeIdentity(listener: () => void): () => void; call<T>(request: (api: StudioClient) => Promise<T>): Promise<T>;
};
let pending: StudioInterrupt[], sent: Array<{ id: string; request: StudioInterruptResolveRequest; options: unknown }>, host: ActionHost | undefined;

beforeEach(() => {
  pending = []; sent = [];
  connection = { api: {} as StudioClient, epoch: 0, gate: { kind: "ready" }, report: () => undefined, subscribe: () => () => undefined,
    subscribeIdentity: () => () => undefined, call: (request) => request(connection.api) };
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

const quantity: StudioInterrupt = {
  id: "run-a:wait:review/items[1]/reply", runId: "run-a", threadId: "t", entryId: "review", workflowId: "review", kind: "wait",
  nodeId: "review", label: "Review batch", childNodeId: "review:items:quantity", childLabel: "Quantity", key: "review/items[1]/reply",
  checkpointId: "cp", reason: "Workflow is waiting for external input.", input: null, answerSchema: null, breakpoint: null, tool: null,
  decisions: ["answer"], status: "pending", createdAt: "2026-11-18T10:00:00.000Z", updatedAt: "2026-11-18T10:00:00.000Z", expiresAt: null,
  resolution: null
};
// No label on either step: the ids name them.
const title: StudioInterrupt = { ...quantity, id: "run-a:wait:review/items[0]/reply", key: "review/items[0]/reply", label: null,
  childNodeId: "review:items:title", childLabel: null };
const own: StudioInterrupt = { ...quantity, id: "run-a:wait:ask", key: "ask", nodeId: "ask", label: "Ask" };
delete (own as { childNodeId?: string }).childNodeId;
delete (own as { childLabel?: string | null }).childLabel;

function mountPanel(): ActionHost {
  host = new ActionHost(() => createElement(DecisionPanel, { selection: { kind: "decision" }, entryId: "review", graph: undefined, runId: "run-a",
    run: undefined, stepIndex: undefined, tab: undefined, selectTab: () => undefined, readOnly: false, onRun: () => undefined, runNote: undefined,
    close: () => undefined }));
  return host;
}
const html = () => renderToStaticMarkup(createElement("div", {}, host!.tree));

describe("a decision lifted from an embedded child", () => {
  it("the panel's asks line names the parent and the child step", () => {
    pending = [quantity];
    mountPanel();
    expect(html()).toContain("<strong>Review batch › Quantity</strong> needs an answer");
    expect(html()).toContain("Send answer");
    expect(html()).not.toContain("disabled");
  });

  it("the choice between pending decisions names each lifted one by both steps, ids where no label is set", () => {
    pending = [title, quantity, own];
    mountPanel();
    const choices = [...html().matchAll(/data-testid="decision-choice"[^>]*>([^<]*)</g)].map((match) => match[1]);
    expect(choices).toEqual(["review › title", "Review batch › Quantity", "Ask"]);
    expect(html()).not.toContain("disabled");
    click(host!, "decision-choice", 1);
    expect(html()).toContain(`data-interrupt-id="${quantity.id}" data-kind="wait"`);
    expect(html()).toContain("<strong>Review batch › Quantity</strong>");
  });

  it("the waiting list's row names both steps", () => {
    pending = [quantity, own];
    // The open list listens for Escape and outside clicks on the document; nothing here dispatches either.
    vi.stubGlobal("document", { addEventListener: () => undefined, removeEventListener: () => undefined });
    host = new ActionHost(() => createElement(WaitingBadge));
    click(host, "waiting-badge");
    const rows = [...html().matchAll(/class="waiting-what">([^<]*)</g)].map((match) => match[1]);
    expect(rows).toEqual(["Review batch › Quantity needs an answer", "Ask needs an answer"]);
  });

  it("the story's other-waiting line and the decided note name the child step", () => {
    expect(alsoWaiting("Review batch", childStepName(quantity) ?? quantity.label)).toBe("Review batch · Quantity");
    expect(alsoWaiting("Review batch", childStepName(title) ?? title.label)).toBe("Review batch · title");
    expect(childStepName(own)).toBeUndefined();
    const resolution = { decision: "answer" as const, reason: null, answer: 2, actor: "local", resolvedAt: "not a time", receiptId: "r" };
    expect(decidedWords(quantity, resolution)).toContain("Quantity");
    expect(decidedWords(quantity, resolution)).not.toContain("Review batch");
  });
});
