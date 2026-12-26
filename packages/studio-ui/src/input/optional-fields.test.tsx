// The composer's form at rest asks only for what the agent needs (STUDIO-10X §6.4, finding 6f of the S1 verify): the
// Order router's optional Fast-lane limit waits behind "+ 1 optional"; a value of its own (typed or recalled) or a
// problem on it shows it; decision forms (no collapseOptional) never hide an optional field such as a reason.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formFromSchema, type FormField } from "./form-schema.js";
import { fitProblem, fitRemark, schemaField } from "./json-fit.js";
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

describe("a field without a control in a run's form", () => {
  it("is a small JSON box that says why, named by its label, beside the fields that have one", () => {
    const form = formFromSchema(
      {
        type: "object",
        required: ["customer", "where"],
        properties: {
          customer: { type: "string", title: "Customer" },
          where: {
            title: "Where",
            description: "Where to deliver.",
            oneOf: [{ type: "string" }, { type: "object" }],
          },
        },
      },
      true,
    ) as { ok: true; field: FormField };
    const draft = setDraft(emptyDraft(form.field), "/where", '"at home"');
    const html = renderToStaticMarkup(
      <SchemaForm
        field={form.field}
        draft={draft}
        problems={new Map()}
        readOnly={false}
        onChange={() => undefined}
      />,
    );
    expect(html).toContain('data-field="/customer"');
    expect(html).toMatch(
      /<label for="input-field-where"[^>]*>Where<\/label><textarea id="input-field-where"[^>]*aria-describedby="input-field-where-about"[^>]*>&quot;at home&quot;<\/textarea>/,
    );
    expect(html).toContain(
      "Where to deliver. Write this one as JSON: its schema uses oneOf.",
    );
  });
});

describe("a text without its declared format", () => {
  const schema = {
    type: "object",
    properties: { at: { type: "string", format: "date-time", title: "At" } },
    required: ["at"],
  };
  const example = "for example 2026-03-31T09:30:00Z.";

  it("is remarked on at its field, quietly, and is no problem", () => {
    const at = schemaField(schema)!;
    const html = renderToStaticMarkup(
      <SchemaForm
        field={at}
        draft={setDraft(emptyDraft(at), "/at", "2026-03-31")}
        problems={new Map()}
        readOnly={false}
        onChange={() => undefined}
      />,
    );
    expect(html).toContain(`This does not look like a date and time, ${example} It is sent as it is.`);
    expect(html).toContain('aria-describedby="input-field-at-remark"');
    expect(html).toContain('aria-invalid="false"');
    expect(html).not.toContain('role="alert"');
  });

  it("is remarked on in the JSON box, which it fits", () => {
    const at = schemaField(schema);
    const raw = JSON.stringify({ at: "2026-03-31" });
    expect(fitProblem("Shop", raw, false, at)).toBeUndefined();
    expect(fitRemark(raw, at)).toBe(`/at does not look like a date and time, ${example}`);
    expect(fitRemark("{", at)).toBeUndefined();
  });
});
