// After Approve all in this window, the open cards say "Approved by you · <step> · <time>", never "Decided by you in another
// window": the batch is sent by the page's hook, not by the card, so the card asks which decisions this window sent. A decision
// made in another window still says so.
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioInterrupt } from "@omega/studio-protocol/client";
import { ActionHost, click } from "../presets/actions.test-helpers.js";
import { DecisionCard } from "./DecisionCard.js";
import { useDecideAll } from "./useDecideAll.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, gate: connection.gate, epoch: connection.epoch }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending: [], known: {}, record: (item: StudioInterrupt) => { cards.set(item.id, item); host!.dirty = true; } }) }));

let connection: { api: StudioClient; epoch: number; gate: { kind: "ready" }; call<T>(request: (api: StudioClient) => Promise<T>): Promise<T> };
let cards: Map<string, StudioInterrupt>, host: ActionHost | undefined;

const approval = (id: string, label: string): StudioInterrupt => ({
  id, runId: "run-a", threadId: "t", entryId: "support", workflowId: "support", kind: "approval", nodeId: id, label, key: id,
  checkpointId: "cp", reason: "Check it.", input: null, answerSchema: null, breakpoint: null, tool: null, decisions: ["approve", "reject"],
  status: "pending", createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null, resolution: null
});
const resolvedBy = (item: StudioInterrupt, actor: string): StudioInterrupt => ({ ...item, status: "resolved", updatedAt: "2026-10-17T10:05:00.000Z",
  resolution: { decision: "approve", reason: null, answer: null, actor, resolvedAt: "2026-10-17T10:05:00.000Z", receiptId: `rc-${item.id}` } });

function Page({ ids }: { ids: readonly string[] }): ReactElement {
  const all = useDecideAll();
  return createElement("div", {},
    createElement("button", { "data-testid": "all", onClick: () => all.approveAll(ids.map((id) => cards.get(id)!), () => undefined) }),
    ...ids.map((id) => createElement(DecisionCard, { key: id, interrupt: cards.get(id)!, asker: id, view: undefined, title: (node: string) => node,
      onDecided: () => undefined, onSelectNode: () => undefined, canOpenRecord: false, mayTakeFocus: () => false })));
}
const mount = (ids: readonly string[]) => { host = new ActionHost(() => createElement(Page, { ids })); return host; };
const html = () => renderToStaticMarkup(createElement("div", {}, host!.tree));

beforeEach(() => {
  cards = new Map([approval("d1", "Discount"), approval("r1", "Refund"), approval("o1", "Other")].map((item) => [item.id, item] as const));
  const api = { send: (_m: string, _p: string, body: { resolutions: { interruptId: string }[] }) =>
    Promise.resolve({ receipts: body.resolutions.map((item) => ({ id: `rc-${item.interruptId}`, actor: "local", at: "2026-10-17T10:05:00.000Z", interruptId: item.interruptId, runId: "run-a" })) }) } as unknown as StudioClient;
  connection = { api, epoch: 0, gate: { kind: "ready" }, call: (request) => request(connection.api) };
});
afterEach(() => { host?.unmount(); host = undefined; });

describe("who decided, on the cards", () => {
  it("after Approve all in this window, every card says Approved by you with its step, none says another window", async () => {
    mount(["d1", "r1"]);
    click(host!, "all");
    await host!.settle();
    const text = html();
    expect(text).toContain("Approved by you · Discount · ");
    expect(text).toContain("Approved by you · Refund · ");
    expect(text).not.toContain("another window");
  });

  it("a decision taken in another window still says another window", () => {
    // (Interrupt ids are unique, so the set the first test filled holds none of this one's.)
    mount(["o1"]);
    cards.set("o1", resolvedBy(cards.get("o1")!, "local"));
    host!.dirty = true; host!.render();
    expect(html()).toContain("Decided by you in another window: Approved");
  });
});
