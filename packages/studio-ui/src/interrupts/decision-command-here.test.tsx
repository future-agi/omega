// A Command resume taken in this window is this window's decision: the card that shows its resolution says "by you", never
// "Decided by you in another window". The resume is sent by the page's hook (not by the card that later shows the
// resolution), so the card asks which decisions this window sent, as it does after Approve all (decided-here.ts). A resume
// the server refused is not decided here.
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioInterrupt, StudioResumeRequest } from "@omega/studio-protocol/client";
import { ActionHost, click } from "../presets/actions.test-helpers.js";
import { DecisionCard } from "./DecisionCard.js";
import { useDecide } from "./useDecide.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, gate: connection.gate, epoch: connection.epoch }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending: [], known: {}, record: () => undefined }) }));

let connection: { api: StudioClient; epoch: number; gate: { kind: "ready" }; call<T>(request: (api: StudioClient) => Promise<T>): Promise<T> };
let shown: StudioInterrupt, host: ActionHost | undefined, outcome: () => Promise<unknown>, resumes: StudioResumeRequest[];

const wait = (id: string): StudioInterrupt => ({
  id, runId: "run-a", threadId: "t", entryId: "graph", workflowId: "graph", kind: "wait", nodeId: "a", label: null, key: "langgraph:cp",
  checkpointId: "cp", reason: "The graph called interrupt().", input: null, answerSchema: null, breakpoint: null, tool: null, decisions: ["answer"],
  status: "pending", createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null, resolution: null
});
const resolved = (item: StudioInterrupt): StudioInterrupt => ({ ...item, status: "resolved", updatedAt: "2026-10-17T10:05:00.000Z",
  resolution: { decision: "answer", reason: null, answer: "yes", actor: "local", resolvedAt: "2026-10-17T10:05:00.000Z", receiptId: `rc-${item.id}` } });

// The sender is a hook of its own, apart from the card that shows the outcome (a new card mounts per decision).
function Page({ source }: { source: StudioInterrupt }): ReactElement {
  const state = useDecide(source, () => undefined);
  return createElement("div", {},
    createElement("button", { "data-testid": "send", onClick: () => state.decideWithCommand("yes", { goto: ["b"] }) }),
    createElement(DecisionCard, { interrupt: shown, asker: "Ask", view: undefined, title: (node: string) => node,
      onDecided: () => undefined, onSelectNode: () => undefined, canOpenRecord: false, mayTakeFocus: () => false }));
}
const mount = (item: StudioInterrupt) => { shown = item; host = new ActionHost(() => createElement(Page, { source: item })); };
const html = () => renderToStaticMarkup(createElement("div", {}, host!.tree));

beforeEach(() => {
  resumes = []; outcome = () => Promise.resolve({});
  const api = { resume: (_runId: string, request: StudioResumeRequest) => { resumes.push(request); return outcome(); } } as unknown as StudioClient;
  connection = { api, epoch: 0, gate: { kind: "ready" }, call: (request) => request(connection.api) };
});
afterEach(() => { host?.unmount(); host = undefined; });

describe("who decided, after a Command resume", () => {
  it("after a Command resume is taken in this window, the card says by you, not another window", async () => {
    const item = wait("cmd-1");
    mount(item);
    click(host!, "send");
    await host!.settle();
    expect(resumes).toHaveLength(1);
    shown = resolved(item); host!.dirty = true; host!.render();
    expect(html()).not.toContain("another window");
    expect(html()).toContain("by you");
  });

  it("a Command resume the server refused is not decided here: a resolution that then arrives says another window", async () => {
    outcome = () => Promise.reject(new Error("Resume requires the current waiting checkpoint"));
    const item = wait("cmd-2");
    mount(item);
    click(host!, "send");
    await host!.settle();
    shown = resolved(item); host!.dirty = true; host!.render();
    expect(html()).toContain("another window");
  });
});
