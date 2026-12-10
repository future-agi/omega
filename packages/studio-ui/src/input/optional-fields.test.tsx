// The composer's form at rest asks only for what the agent needs (STUDIO-10X §6.4, finding 6f of the S1 verify): the
// Order router's optional Fast-lane limit waits behind "+ 1 optional"; a value of its own (typed or recalled) or a
// problem on it shows it; decision forms (no collapseOptional) never hide an optional field such as a reason.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formFromSchema, type FormField } from "./form-schema.js";
import { emptyDraft, setDraft } from "./form-value.js";
import { optionalShown, SchemaForm } from "./SchemaForm.js";

const ROUTER = formFromSchema({
  type: "object", required: ["order_id", "amount", "country"],
  properties: {
    order_id: { type: "string", title: "Order" }, amount: { type: "number", title: "Amount" }, country: { type: "string", title: "Country" },
    fast_lane_limit: { type: "number", title: "Fast-lane limit" }
  }
});
const field = (ROUTER as { ok: true; field: FormField }).field;
const render = (draft = emptyDraft(field), problems: ReadonlyMap<string, string> = new Map(), collapseOptional = true) =>
  renderToStaticMarkup(<SchemaForm field={field} draft={draft} problems={problems} readOnly={false} collapseOptional={collapseOptional} onChange={() => undefined} />);

describe("optional fields in the composer's form", () => {
  it("wait behind + 1 optional at rest; the required fields show", () => {
    const html = render();
    for (const path of ["/order_id", "/amount", "/country"]) expect(html).toContain(`data-field="${path}"`);
    expect(html).not.toContain('data-field="/fast_lane_limit"');
    expect(html).toContain('data-testid="form-optional-toggle"');
    expect(html).toContain("+ 1 optional");
  });

  it("show when they hold a value of their own or a problem, and then nothing is left to open", () => {
    const set = setDraft(emptyDraft(field), "/fast_lane_limit", "250");
    expect(optionalShown((field as Extract<FormField, { kind: "object" }>).properties[3]!.field, set, new Map())).toBe(true);
    const html = render(set);
    expect(html).toContain('data-field="/fast_lane_limit"');
    expect(html).not.toContain("+ 1 optional");
    expect(render(emptyDraft(field), new Map([["/fast_lane_limit", "Enter a number"]]))).toContain('data-field="/fast_lane_limit"');
  });

  it("are never hidden outside the composer (a decision's reason stays on screen)", () => {
    const html = render(emptyDraft(field), new Map(), false);
    expect(html).toContain('data-field="/fast_lane_limit"');
    expect(html).not.toContain("optional</button>");
  });
});
