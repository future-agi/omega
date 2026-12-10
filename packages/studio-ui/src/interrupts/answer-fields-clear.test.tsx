// A field's refusal goes as soon as what it holds is valid, and a refused send puts the cursor in the first field to fix.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formValue, setDraft, emptyDraft } from "../input/form-value.js";
import { stillRefused } from "./answer-fields-clear.js";
import { answerFormOf } from "./answer-schema.js";

void renderToStaticMarkup;
const schema = {
  type: "object", title: "Plan change",
  properties: { plan: { type: "string", title: "Plan", enum: ["basic", "pro"] }, seats: { type: "integer", title: "Seats", minimum: 1 } },
  required: ["plan", "seats"]
};
const interrupt = { id: "i1", kind: "wait", nodeId: "plan", reason: "Which plan?", input: null, answerSchema: schema } as never;

describe("refusals clear when the field is valid", () => {
  it("keeps only the fields that are still wrong", () => {
    const form = answerFormOf(interrupt);
    expect(form?.ok).toBe(true);
    if (form?.ok !== true) return;
    const refused = new Map([["/plan", "Choose Plan."], ["/seats", "Fill in Seats."]]);
    let draft = emptyDraft(form.field);
    expect(formValue(form.field, draft).ok).toBe(false);
    draft = setDraft(draft, "/plan", "1");
    expect([...stillRefused(form.field, draft, refused).keys()]).toEqual(["/seats"]);
    draft = setDraft(draft, "/seats", "2");
    expect(stillRefused(form.field, draft, refused).size).toBe(0);
  });
});
