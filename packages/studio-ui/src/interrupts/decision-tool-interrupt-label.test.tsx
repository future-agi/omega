// The answer box of a wait raised by workflowInterrupt() takes words or JSON, so its label does not say JSON.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { ActionHost, change, controls } from "../presets/actions.test-helpers.js";
import { WaitForm } from "./DecisionForms.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const asked: StudioInterrupt = {
  id: "run-a:wait:ship", runId: "run-a", threadId: null, entryId: "ship", workflowId: "ship", kind: "wait", nodeId: "ship", label: null,
  key: "ship:interrupt:0", checkpointId: "cp", reason: "Tool step ship is waiting for an answer.",
  input: { question: "Which carrier for B-77?", options: ["ups", "dhl"] }, answerSchema: null, breakpoint: null, tool: null, decisions: ["answer"],
  status: "pending", createdAt: "2026-11-22T10:00:00.000Z", updatedAt: "2026-11-22T10:00:00.000Z", expiresAt: null, resolution: null
};

let host: ActionHost | undefined;
let sent: unknown[][];
afterEach(() => { host?.unmount(); host = undefined; });

function mount(item: StudioInterrupt): ActionHost {
  sent = [];
  host = new ActionHost(() => createElement(WaitForm, { interrupt: item, busy: false, problems: new Map(),
    decide: (...args: unknown[]) => { sent.push(args); } }));
  return host;
}
function submit() {
  const form = controls(host!.tree, "wait-form")[0] as unknown as { props: { onSubmit: (event: { preventDefault(): void }) => void } };
  form.props.onSubmit({ preventDefault: () => undefined }); host!.render();
}
const html = () => renderToStaticMarkup(createElement("div", {}, host!.tree));

describe("the label of a tool step's answer box", () => {
  it("reads Answer for a tool step's question, and Answer (JSON) for an ordinary wait", () => {
    mount(asked);
    expect(html()).toMatch(/<label[^>]*class="field-label"[^>]*>Answer<\/label>/);
    host!.unmount();
    mount({ ...asked, key: "ship", reason: "Waiting.", input: null });
    expect(html()).toMatch(/<label[^>]*class="field-label"[^>]*>Answer \(JSON\)<\/label>/);
  });
});
