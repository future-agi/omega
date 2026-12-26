// A run asks what still waits again, under a new id, when another of its questions is decided: what a person had changed for the
// old one goes along to the question that asks the same, and never to one that asks something else.
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost } from "../presets/actions.test-helpers.js";
import {
  askedNow,
  clearAllDrafts,
  draftedIds,
  followQuestions,
  useKept,
  useDraftCameFrom,
  useStartedAnew,
} from "./kept-drafts.js";

vi.mock("react", async (original) =>
  (await import("../presets/actions.test-helpers.js")).hookReact(
    await original<typeof import("react")>(),
  ),
);

const at = "2026-12-26T10:00:00.000Z";
const ask = (id: string, over: Partial<StudioInterrupt> = {}): StudioInterrupt => ({
  id,
  runId: "run-a",
  threadId: "t",
  entryId: "payout",
  workflowId: "payout",
  kind: "approval",
  nodeId: "refund",
  label: "Refund",
  key: "refund",
  checkpointId: `cp-${id.split("#")[1] ?? "1"}`,
  reason: "Pays money back.",
  input: { amount: 300 },
  answerSchema: null,
  breakpoint: null,
  tool: null,
  decisions: ["approve", "reject"],
  status: "pending",
  createdAt: at,
  updatedAt: at,
  expiresAt: null,
  resolution: null,
  ...over,
});
const discount = (id: string) =>
  ask(id, { nodeId: "discount", key: "discount", input: { amount: 50 } });
const done = (item: StudioInterrupt, status: "resolved" | "withdrawn" = "resolved") => ({
  [item.id]: { ...item, status, updatedAt: "2026-12-26T10:01:00.000Z" },
});

let hosts: ActionHost[] = [];
/** What a form of this question holds, and a way to change it. */
function form(id: string) {
  let held: [string, (next: string) => void] = ["", () => undefined];
  let anew = false;
  let from: string | undefined;
  const Form = () => {
    held = useKept(id, "edit-json", () => '{"amount":300}');
    anew = useStartedAnew(id);
    from = useDraftCameFrom(id);
    return createElement("p", {}, held[0]);
  };
  const host = new ActionHost(() => createElement(Form));
  hosts.push(host);
  return {
    text: () =>
      renderToStaticMarkup(host.tree).replace(/<[^>]+>|&quot;/g, (part) =>
        part === "&quot;" ? '"' : "",
      ),
    type: (next: string) => held[1](next),
    startedAnew: () => anew,
    from: () => from,
  };
}
beforeEach(() => clearAllDrafts());
afterEach(() => {
  for (const host of hosts) host.unmount();
  hosts = [];
  clearAllDrafts();
});

describe("a question that is asked again", () => {
  it("has the change that was made for it before", () => {
    const refund = ask("refund#1");
    followQuestions([refund, discount("discount#1")]);
    form("refund#1").type('{"amount":100}');
    const again = ask("refund#2");
    followQuestions([again], { ...done(discount("discount#1")), ...done(refund, "withdrawn") });
    expect(form("refund#2").text()).toBe('{"amount":100}');
    expect([draftedIds(["refund#1", "refund#2"]), form("refund#2").from()]).toEqual([
      ["refund#2"],
      "refund#1",
    ]);
    // And once more, from the second to a third.
    followQuestions([ask("refund#3")], done(again, "withdrawn"));
    expect(form("refund#3").text()).toBe('{"amount":100}');
    expect(askedNow("refund#1", [ask("refund#3"), discount("discount#4")])).toBe("refund#3");
  });

  it("starts as it is asked when it asks for something else, and says that the change was for another request", () => {
    followQuestions([ask("refund#1")]);
    form("refund#1").type('{"amount":100}');
    followQuestions([ask("refund#2", { input: { amount: 900 } })]);
    const now = form("refund#2");
    expect([now.text(), now.startedAnew(), draftedIds(["refund#2"])]).toEqual([
      '{"amount":300}',
      true,
      [],
    ]);
    expect(askedNow("refund#1", [ask("refund#2", { input: { amount: 900 } })])).toBe("refund#1");
    // A later question that asks the first again does not bring the old change back.
    followQuestions([ask("refund#3")]);
    expect(form("refund#3").text()).toBe('{"amount":300}');
  });

  it("is another one too when only its words differ: they can name who is paid", () => {
    followQuestions([ask("refund#1", { reason: "Pays Lind back." })]);
    form("refund#1").type('{"amount":100}');
    followQuestions([ask("refund#2", { reason: "Pays Berg back." })]);
    const now = form("refund#2");
    expect([now.text(), now.startedAnew()]).toEqual(['{"amount":300}', true]);
  });

  it("is known by the same input in another order of its keys, and not by another limit on the change", () => {
    const schema = { type: "object", properties: { amount: { maximum: 300 } } };
    followQuestions([ask("refund#1", { input: { amount: 300, to: "Lind" }, inputSchema: schema })]);
    form("refund#1").type("changed");
    followQuestions([ask("refund#2", { input: { to: "Lind", amount: 300 }, inputSchema: schema })]);
    expect(form("refund#2").text()).toBe("changed");
    const wider = { type: "object", properties: { amount: { maximum: 900 } } };
    followQuestions([ask("refund#3", { input: { to: "Lind", amount: 300 }, inputSchema: wider })]);
    const now = form("refund#3");
    expect([now.text(), now.startedAnew()]).toEqual(['{"amount":300}', true]);
  });

  it("gets no change from a question that was decided, or that still waits beside it", () => {
    followQuestions([ask("refund#1")]);
    form("refund#1").type('{"amount":100}');
    followQuestions([ask("refund#2")], done(ask("refund#1")));
    expect([form("refund#2").text(), draftedIds(["refund#1", "refund#2"])]).toEqual([
      '{"amount":300}',
      [],
    ]);
    form("refund#2").type('{"amount":20}');
    // Two copies of one step ask at the same checkpoint: a change stays with the copy it was made for.
    const copy = ask("copy#2");
    followQuestions([ask("refund#2"), copy], done(ask("refund#1")));
    expect([form("copy#2").text(), form("refund#2").text()]).toEqual([
      '{"amount":300}',
      '{"amount":20}',
    ]);
    // Asked again, nobody can say which copy is which: both start as they are asked, and say so.
    followQuestions([ask("refund#3"), ask("copy#3")], done(ask("refund#1")));
    for (const id of ["refund#3", "copy#3"]) {
      const now = form(id);
      expect([id, now.text(), now.startedAnew()]).toEqual([id, '{"amount":300}', true]);
    }
  });

  it("does not take a draft that was typed for it already", () => {
    followQuestions([ask("refund#1")]);
    form("refund#1").type('{"amount":100}');
    form("refund#2").type('{"amount":7}');
    followQuestions([ask("refund#2")]);
    expect(form("refund#2").text()).toBe('{"amount":7}');
  });

  it("keeps a tool call's change when the model asks the same call again under another call id", () => {
    const call = (id: string, callId: string, euro = 300) =>
      ask(id, {
        kind: "tool",
        nodeId: "desk",
        key: callId,
        checkpointId: "cp",
        input: { euro },
        tool: { toolName: "pay_back", callId, inputSchema: null, tag: "destructive", risk: null },
      });
    followQuestions([call("tool#1", "call_a")]);
    form("tool#1").type("euro 100");
    followQuestions([], done(call("tool#1", "call_a"), "withdrawn"));
    followQuestions([call("tool#2", "call_b")]);
    expect(form("tool#2").text()).toBe("euro 100");
    // Two alike that wait together are two payments, not one asked again.
    followQuestions([call("tool#2", "call_b"), call("tool#3", "call_c")]);
    followQuestions([call("tool#3", "call_c")]);
    expect(form("tool#3").text()).toBe('{"amount":300}');
  });
});
