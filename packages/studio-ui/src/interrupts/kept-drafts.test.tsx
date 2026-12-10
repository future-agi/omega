// A question's draft (its reason, its typed answer, its chosen mode) stays with that question while the person looks at
// another one, and comes back when they return, until it is sent or cleared. Real forms on the Node lifecycle host; the
// card that is shown is chosen by key, as the story and the DECISION panel choose it.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { ApprovalForm, WaitForm } from "./DecisionForms.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const at = "2026-11-22T10:00:00.000Z";
const base = (id: string, extra: Partial<StudioInterrupt>): StudioInterrupt => ({
  id, runId: "run-a", threadId: "t", entryId: "approval-pair", workflowId: "approval-pair", kind: "approval", nodeId: id, label: id, key: id,
  checkpointId: "cp", reason: "Needs a person.", input: null, answerSchema: null, breakpoint: null, tool: null, decisions: ["approve", "reject"],
  status: "pending", createdAt: at, updatedAt: at, expiresAt: null, resolution: null, ...extra
});
const props = { busy: false, problems: new Map<string, string>(), decide: () => undefined };

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });
const value = (id: string) => controls(host!.tree, id)[0]?.props.value;

describe("a question's draft stays while another question is shown", () => {
  it("keeps an approval's reason across Refund → Discount → Refund, each question its own", () => {
    let chosen = "refund-1";
    host = new ActionHost(() => <ApprovalForm key={chosen} interrupt={base(chosen, {})} {...props} />);
    change(host, "decision-reason", "Over the limit, refund half");
    chosen = "discount-1"; host.render();
    expect(value("decision-reason")).toBe("");
    change(host, "decision-reason", "Fine for a repeat customer");
    chosen = "refund-1"; host.render();
    expect(value("decision-reason")).toBe("Over the limit, refund half");
    chosen = "discount-1"; host.render();
    expect(value("decision-reason")).toBe("Fine for a repeat customer");
  });

  it("keeps a wait's typed answer and its Raw JSON choice across a switch", () => {
    let chosen = "ask-1";
    const schema = { type: "object", required: ["reply"], properties: { reply: { type: "string", title: "Reply" } } };
    host = new ActionHost(() => <WaitForm key={chosen} interrupt={base(chosen, { kind: "wait", decisions: ["answer"], answerSchema: schema })} {...props} />);
    click(host, "answer-mode");
    change(host, "answer-raw", '{"reply":"gold"}');
    chosen = "ask-2"; host.render();
    expect(controls(host.tree, "answer-raw")).toHaveLength(0);
    chosen = "ask-1"; host.render();
    expect(value("answer-raw")).toBe('{"reply":"gold"}');
  });
});
