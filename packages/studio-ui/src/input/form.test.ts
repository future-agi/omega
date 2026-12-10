// The input form's model on the fixture's `checkout` schema: the fields it lays out, the exact JSON a draft
// sends (optional fields left empty are left out), the problems it finds before any request, recall and
// raw-JSON checks, and the schemas it refuses to fake.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { formFromSchema, type FormField } from "./form-schema.js";
import { draftFromValue, draftValue, emptyDraft, formValue, setDraft, valueProblems, type Draft } from "./form-value.js";

const manifest = JSON.parse(readFileSync(fileURLToPath(new URL("../../../studio/fixtures/studio-fixture/omega.studio.json", import.meta.url)), "utf8"));
const schemaOf = (id: string) => manifest.entries.find((entry: { id: string }) => entry.id === id).inputSchema;
const checkout = (): FormField => {
  const form = formFromSchema(schemaOf("checkout"));
  if (!form.ok) throw new Error(form.reason);
  return form.field;
};
const type = (draft: Draft, edits: Record<string, Draft>) => Object.entries(edits).reduce((current, [path, value]) => setDraft(current, path, value), draft);

describe("the input form", () => {
  it("lays out every field of the checkout schema, with the list starting at its one required item", () => {
    const field = checkout();
    expect(field.kind).toBe("object");
    const kinds = field.kind === "object" ? field.properties.map((property) => [property.key, property.field.kind, property.required]) : [];
    expect(kinds).toEqual([
      ["customer", "object", true], ["items", "list", true], ["priority", "choice", true], ["budget", "number", false],
      ["declineCard", "boolean", false], ["note", "text", false]
    ]);
    expect(emptyDraft(field)).toEqual({ customer: { name: "", vip: null }, items: [{ sku: "", qty: "" }], priority: "", budget: "", declineCard: null, note: "" });
  });

  it("sends exactly what was typed: numbers as numbers, options as declared, untouched optional fields left out", () => {
    const field = checkout();
    const draft = type(emptyDraft(field), {
      "/customer/name": "Ada", "/customer/vip": true, "/items/0/sku": "A1", "/items/0/qty": "2", "/priority": "2", "/budget": "12.5"
    });
    expect(formValue(field, draft)).toEqual({
      ok: true, value: { customer: { name: "Ada", vip: true }, items: [{ sku: "A1", qty: 2 }], priority: "high", budget: 12.5 }
    });
    const unticked = setDraft(draft, "/declineCard", false);
    expect(formValue(field, unticked)).toMatchObject({ ok: true, value: { declineCard: false } });
  });

  it("finds every problem before any request", () => {
    const field = checkout();
    const result = formValue(field, type(emptyDraft(field), { "/items/0/qty": "1.5", "/budget": "lots" }));
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.problems).toEqual([
      { path: "/customer/name", message: "Fill in Name." },
      { path: "/items/0/sku", message: "Fill in SKU." },
      { path: "/items/0/qty", message: "Quantity must be a whole number." },
      { path: "/priority", message: "Choose Priority." },
      { path: "/budget", message: "Budget must be a number." }
    ]);
    const empty = formValue(field, setDraft(emptyDraft(field), "/items", []));
    expect(empty.ok ? [] : empty.problems.map((problem) => problem.path)).toContain("/items");
    const below = formValue(field, type(emptyDraft(field), { "/items/0/qty": "0" }));
    expect(below.ok ? [] : below.problems.map((problem) => problem.message)).toContain("Quantity must be at least 1.");
  });

  it("recalls a value into the form only when the form sends it back exactly", () => {
    const field = checkout();
    const value = { customer: { name: "Ada" }, items: [{ sku: "A1", qty: 2 }, { sku: "B2", qty: 1 }], priority: "low", declineCard: true };
    const draft = draftFromValue(field, value);
    expect(draft).toBeDefined();
    expect(formValue(field, draft!)).toEqual({ ok: true, value });
    expect(draftFromValue(field, { ...value, extra: 1 })).toBeUndefined();
    expect(draftFromValue(field, { ...value, note: "" })).toBeUndefined();
    expect(draftValue(field, type(emptyDraft(field), { "/customer/name": "Ada", "/budget": "x" }))).toEqual({ customer: { name: "Ada" }, items: [{}] });
  });

  it("checks Raw JSON against the same fields, allowing fields the schema does not close", () => {
    const field = checkout();
    expect(valueProblems(field, { customer: { name: "Ada" }, items: [{ sku: "A1", qty: 2 }], priority: "high", extra: true })).toEqual([]);
    expect(valueProblems(field, { customer: {}, items: "none", priority: "urgent" }).map((problem) => problem.message)).toEqual([
      "/customer needs name.", "/items must be a list.", '/priority must be one of "low", "normal", "high".'
    ]);
    const router = formFromSchema(schemaOf("router"));
    expect(router.ok && valueProblems(router.field, { question: "<img src=x>", link: "javascript:x" })).toEqual([]);
    const closed = formFromSchema({ type: "object", properties: { a: { type: "string" } }, additionalProperties: false });
    expect(closed.ok && valueProblems(closed.field, { a: "x", b: 1 }).map((problem) => problem.message)).toEqual(["The input has no field b."]);
  });

  it("refuses schemas a form cannot show faithfully, and says why", () => {
    expect(formFromSchema({ oneOf: [{ type: "string" }] })).toEqual({ ok: false, reason: "uses oneOf" });
    expect(formFromSchema({ type: ["string", "null"] })).toEqual({ ok: false, reason: "allows more than one type in one field" });
    expect(formFromSchema({ type: "object", properties: { a: { $ref: "#/x" } } })).toEqual({ ok: false, reason: "uses $ref" });
    expect(formFromSchema({ type: "object" })).toEqual({ ok: false, reason: "declares no fields" });
    expect(formFromSchema({ type: "array", items: [{ type: "string" }] })).toEqual({ ok: false, reason: "has a list without one item schema" });
    expect(formFromSchema({ type: "string", title: "Prompt" })).toMatchObject({ ok: true, field: { kind: "text", title: "Prompt", path: "" } });
  });
});

describe("long text", () => {
  it("is a multi-line box when its maxLength is over 120 (a note keeps its lines), else one line", () => {
    expect(formFromSchema({ type: "string", maxLength: 2000 })).toMatchObject({ ok: true, field: { kind: "text", multiline: true } });
    expect(formFromSchema({ type: "string", maxLength: 64 })).toMatchObject({ ok: true, field: { kind: "text", multiline: false } });
    expect(formFromSchema({ type: "string" })).toMatchObject({ ok: true, field: { kind: "text", multiline: false } });
  });
});
