// A wait's answer form marks the fields it needs (a word beside the label and aria-required on the control), and an
// answer sent with one missing says which field is missing, in one line above the buttons as well as under the field.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { WaitForm, missingWords } from "./DecisionForms.js";
import { clearAllDrafts } from "./kept-drafts.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const at = "2026-11-22T10:00:00.000Z";
const wait = (schema: unknown): StudioInterrupt => ({
  id: "ask-1", runId: "run-a", threadId: "t", entryId: "wait-answer", workflowId: "wait-answer", kind: "wait", nodeId: "ask", label: "Ask", key: "ask-1",
  checkpointId: "cp", reason: "Needs an answer.", input: null, answerSchema: schema as never, breakpoint: null, tool: null, decisions: ["answer"],
  status: "pending", createdAt: at, updatedAt: at, expiresAt: null, resolution: null
});
const schema = { type: "object", required: ["plan", "seats"], properties: {
  plan: { type: "string", title: "Plan" }, seats: { type: "integer", title: "Seats" }, note: { type: "string", title: "Note" } } };

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; clearAllDrafts(); });
const html = () => renderToStaticMarkup(<div>{host!.tree}</div>);
const mount = (decide = vi.fn()) => {
  host = new ActionHost(() => <WaitForm interrupt={wait(schema)} busy={false} problems={new Map()} decide={decide} />);
  return decide;
};
const send = () => { (controls(host!.tree, "wait-form")[0]!.props as unknown as { onSubmit: (event: { preventDefault(): void }) => void }).onSubmit({ preventDefault: () => undefined }); host!.render(); };

describe("an answer form marks what it needs", () => {
  it("says required beside each required field and sets aria-required on its control, and leaves the optional one as optional", () => {
    mount();
    const text = html();
    expect(text).toMatch(/Plan<span class="field-required"> \(required\)<\/span>/);
    expect(text).toMatch(/Seats<span class="field-required"> \(required\)<\/span>/);
    expect(text).toMatch(/Note<span class="field-optional"> \(optional\)<\/span>/);
    expect(text.match(/aria-required="true"/g)).toHaveLength(2);
  });

  it("names the missing fields in one line when an answer is sent without them, and sends nothing", () => {
    const decide = mount();
    send();
    expect(decide).not.toHaveBeenCalled();
    const line = controls(host!.tree, "answer-missing")[0];
    expect(line).toBeDefined();
    expect(renderToStaticMarkup(<div>{line}</div>)).toContain("Not sent: Plan and Seats are missing.");
    expect(html()).toContain("Fill in Plan.");
  });

  it("does not mark a required yes/no field, which is valid unchecked", () => {
    host = new ActionHost(() => <WaitForm interrupt={wait({ type: "object", required: ["agree", "plan"], properties: {
      agree: { type: "boolean", title: "Agree" }, plan: { type: "string", title: "Plan" } } })} busy={false} problems={new Map()} decide={vi.fn()} />);
    const text = html();
    expect(text).toMatch(/Plan<span class="field-required">/);
    expect(text).not.toMatch(/Agree<span class="field-required">/);
    expect(text.match(/aria-required="true"/g)).toHaveLength(1);
  });

  it("names each missing field once", () => {
    expect(missingWords(new Map([["/tags/0", "Fill in Tag."], ["/tags/1", "Fill in Tag."], ["/seats", "Fill in Seats."]]))).toBe("Not sent: Tag and Seats are missing.");
    expect(missingWords(new Map([["/tags/0", "Fill in Tag."], ["/tags/1", "Fill in Tag."]]))).toBeUndefined();
  });
});
