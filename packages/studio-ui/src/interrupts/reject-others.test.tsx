// Rejecting an approval fails its run, so every other question the run waits for is withdrawn with it (the server says so:
// "a rejected required approval fails the run at the gate itself", studio interrupts.test.ts). The form says that before
// the click, in a confirm, and a draft typed for a question that is withdrawn stays on its card until it is cleared.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { ApprovalForm } from "./DecisionForms.js";
import { clearAllDrafts, draftWords } from "./kept-drafts.js";
import { withdrawnWords } from "./DecisionCard.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const at = "2026-11-22T10:00:00.000Z";
const approval = (id: string): StudioInterrupt => ({
  id, runId: "run-a", threadId: "t", entryId: "approval-pair", workflowId: "approval-pair", kind: "approval", nodeId: id, label: id, key: id,
  checkpointId: "cp", reason: "Needs a person.", input: null, answerSchema: null, breakpoint: null, tool: null, decisions: ["approve", "reject"],
  status: "pending", createdAt: at, updatedAt: at, expiresAt: null, resolution: null
});

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; clearAllDrafts(); });
const html = () => renderToStaticMarkup(<div>{host!.tree}</div>);
const mount = (othersWaiting: number | undefined, decide: (...args: unknown[]) => void) => {
  host = new ActionHost(() => <ApprovalForm interrupt={approval("refund")} busy={false} problems={new Map()} decide={decide}
    {...(othersWaiting === undefined ? {} : { othersWaiting })} />);
};

describe("rejecting one of several waiting questions", () => {
  it("says before the click that the run ends and the other question goes unanswered, and sends only after the person confirms", () => {
    const decide = vi.fn();
    mount(1, decide);
    change(host!, "decision-reason", "Too much");
    click(host!, "decision-reject");
    expect(decide).not.toHaveBeenCalled();
    expect(html()).toContain("Rejecting ends this run; the other question will not be answered");
    click(host!, "decision-reject-confirm");
    expect(decide).toHaveBeenCalledWith("reject", "Too much");
  });

  it("counts the other questions when more than one waits", () => {
    mount(2, vi.fn());
    change(host!, "decision-reason", "Too much");
    click(host!, "decision-reject");
    expect(html()).toContain("Rejecting ends this run; the other 2 questions will not be answered");
  });

  it("keeps deciding with the reason intact when the person backs out", () => {
    const decide = vi.fn();
    mount(1, decide);
    change(host!, "decision-reason", "Too much");
    click(host!, "decision-reject");
    click(host!, "decision-reject-cancel");
    expect(decide).not.toHaveBeenCalled();
    expect(controls(host!.tree, "decision-reject-confirm")).toHaveLength(0);
    expect(controls(host!.tree, "decision-reason")[0]?.props.value).toBe("Too much");
  });

  it("closes the confirm when the reason is emptied, so a reject never goes out without one", () => {
    const decide = vi.fn();
    mount(1, decide);
    change(host!, "decision-reason", "Too much");
    click(host!, "decision-reject");
    change(host!, "decision-reason", "");
    expect(controls(host!.tree, "decision-reject-confirm")).toHaveLength(0);
    expect(decide).not.toHaveBeenCalled();
  });

  it("closes the confirm when no other question waits any more", () => {
    let others = 1;
    host = new ActionHost(() => <ApprovalForm interrupt={approval("refund")} busy={false} problems={new Map()} decide={vi.fn()} othersWaiting={others} />);
    change(host!, "decision-reason", "Too much");
    click(host!, "decision-reject");
    expect(controls(host!.tree, "decision-reject-confirm")).toHaveLength(1);
    others = 0; host!.render();
    expect(controls(host!.tree, "decision-reject-confirm")).toHaveLength(0);
    expect(html()).not.toContain("the other 0");
  });

  it("rejects at once when nothing else waits", () => {
    const decide = vi.fn();
    mount(undefined, decide);
    change(host!, "decision-reason", "Too much");
    click(host!, "decision-reject");
    expect(decide).toHaveBeenCalledWith("reject", "Too much");
  });

  it("still asks for a reason first when several wait", () => {
    const decide = vi.fn();
    mount(1, decide);
    click(host!, "decision-reject");
    expect(html()).toContain("Add a reason to reject.");
    expect(controls(host!.tree, "decision-reject-confirm")).toHaveLength(0);
  });

  it("names the questions the rejection cancels in its confirm", () => {
    host = new ActionHost(() => <ApprovalForm interrupt={approval("refund")} busy={false} problems={new Map()} decide={vi.fn()}
      othersWaiting={1} othersNames={["Discount"]} />);
    change(host!, "decision-reason", "Too much");
    click(host!, "decision-reject");
    expect(html()).toContain("Rejecting ends this run; the other question will not be answered. Discount is cancelled with it.");
    host!.unmount();
    host = new ActionHost(() => <ApprovalForm interrupt={approval("refund")} busy={false} problems={new Map()} decide={vi.fn()}
      othersWaiting={2} othersNames={["Discount", "Shipping"]} />);
    change(host!, "decision-reason", "Too much");
    click(host!, "decision-reject");
    expect(html()).toContain("Discount and Shipping are cancelled with it.");
  });

  it("words a question withdrawn by another's rejection as that rejection, not as a failed turn", () => {
    const at = "2026-11-22T10:00:00.000Z";
    const time = new Date(Date.parse(at)).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    expect(withdrawnWords(at, "failed", false, undefined, "Refund")).toBe(`Nothing to decide: rejecting Refund ended this turn at ${time}.`);
    expect(withdrawnWords(at, "failed", false, undefined, "Refund")).not.toContain("failed");
  });

  it("words a question's draft for its withdrawn card", () => {
    mount(1, vi.fn());
    change(host!, "decision-reason", "Fine for a repeat customer");
    expect(draftWords("refund")).toBe("Fine for a repeat customer");
    expect(draftWords("discount")).toBeUndefined();
  });
});
