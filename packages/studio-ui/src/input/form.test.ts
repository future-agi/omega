// The input form's model on the fixture's `checkout` schema: the fields it lays out, the exact JSON a draft
// sends (optional fields left empty are left out), the problems it finds before any request, recall and
// raw-JSON checks, and the schemas it refuses to fake.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { formFromSchema, type FormField } from "./form-schema.js";
import { draftFromValue, draftValue, emptyDraft, formatRemark, formValue, setDraft, valueProblems, valueRemarks, type Draft } from "./form-value.js";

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

describe("a run's input, whose form one field never takes away", () => {
  const of = (properties: Record<string, unknown>, required: string[] = []) => {
    const form = formFromSchema({ type: "object", properties, required }, true);
    if (!form.ok) throw new Error(form.reason);
    return form.field;
  };
  const text = { type: "string" };
  const order = () => of({ customer: text, quantity: { type: "integer", minimum: 1, maximum: 20 }, note: { type: ["string", "null"] } }, ["customer", "quantity"]);

  it("shows a value that may be null as its own field, optional or not, in each way a schema says so", () => {
    for (const note of [{ type: ["string", "null"] }, { anyOf: [text, { type: "null" }] }, { oneOf: [{ type: "null" }, text] }]) {
      expect(of({ note: { ...note, title: "Note", description: "For the driver" } })).toMatchObject({
        kind: "object", properties: [{ key: "note", field: { kind: "text", title: "Note", description: "For the driver", nullable: true, path: "/note" } }]
      });
    }
    const field = order();
    expect(formValue(field, emptyDraft(field))).toEqual({ ok: false, problems: [{ path: "/customer", message: "Fill in customer." }, { path: "/quantity", message: "Fill in quantity." }] });
    expect(formValue(field, type(emptyDraft(field), { "/customer": "Ada", "/quantity": "3" }))).toEqual({ ok: true, value: { customer: "Ada", quantity: 3 } });
    expect(valueProblems(field, { customer: "Ada", quantity: 30, note: null }).map((problem) => problem.message)).toEqual(["/quantity must be at most 20."]);
    expect(valueProblems(field, {}).map((problem) => problem.message)).toEqual(["The input needs customer.", "The input needs quantity."]);
  });

  it("sends null for a required field that is left empty, and gives back a null it was given", () => {
    const field = of({ note: { type: ["string", "null"] }, count: { type: ["integer", "null"] }, tags: { type: ["array", "null"], items: text }, agreed: { type: ["boolean", "null"] } }, ["note", "count", "tags", "agreed"]);
    const empty = { note: null, count: null, tags: null, agreed: null };
    expect(formValue(field, emptyDraft(field))).toEqual({ ok: true, value: empty });
    expect(formValue(field, draftFromValue(field, empty)!)).toEqual({ ok: true, value: empty });
    // The shape a Python type gives: an optional value whose default is null.
    const optional = of({ note: { anyOf: [text, { type: "null" }], default: null } });
    expect(formValue(optional, emptyDraft(optional))).toEqual({ ok: true, value: { note: null } });
    expect(formValue(optional, type(emptyDraft(optional), { "/note": "ring twice" }))).toEqual({ ok: true, value: { note: "ring twice" } });
    expect(draftFromValue(order(), { customer: "Ada", quantity: 1, note: null })).toBeDefined();
  });

  it("leaves a field without a control to JSON, says why, and still checks the others", () => {
    const field = of({ customer: text, where: { oneOf: [{ type: "object" }, text], description: "Where to" }, either: { type: ["string", "number", "null"] }, shop: { $ref: "#/$defs/Shop" }, stops: { type: "array", items: { anyOf: [text, { type: "number" }] } } }, ["customer", "where", "either"]);
    expect(field).toMatchObject({ properties: [
      { key: "customer", field: { kind: "text" } },
      { key: "where", field: { kind: "json", reason: "uses oneOf", description: "Where to" } },
      { key: "either", field: { kind: "json", reason: "allows more than one type in one field", nullable: true } },
      { key: "shop", field: { kind: "json", reason: "uses $ref" } },
      { key: "stops", field: { kind: "list", item: { kind: "json", reason: "uses anyOf" } } }
    ] });
    expect(formValue(field, emptyDraft(field))).toEqual({ ok: false, problems: [{ path: "/customer", message: "Fill in customer." }, { path: "/where", message: "Fill in where." }] });
    const typed = { "/customer": "Ada", "/where": "at home", "/shop": '{"id": 3}' };
    expect(formValue(field, type(emptyDraft(field), typed))).toEqual({ ok: false, problems: [{ path: "/where", message: "where must be JSON: put text in double quotes." }] });
    const value = { customer: "Ada", where: "at home", either: null, shop: { id: 3 } };
    expect(formValue(field, type(emptyDraft(field), { ...typed, "/where": '"at home"' }))).toEqual({ ok: true, value });
    expect(formValue(field, draftFromValue(field, value)!)).toEqual({ ok: true, value });
  });

  it("checks the length and the pattern of a text, typed or in JSON, and leaves a pattern it cannot read", () => {
    const field = of({ zip: { type: "string", pattern: "^[0-9]{5}$" }, code: { type: "string", minLength: 3, maxLength: 4 }, odd: { type: "string", pattern: "(" } });
    const wrong = { zip: "10a", code: "ab", odd: "x" };
    const words = ["must match the pattern ^[0-9]{5}$.", "must have at least 3 characters."];
    const typed = Object.fromEntries(Object.entries(wrong).map(([key, value]) => [`/${key}`, value]));
    const result = formValue(field, type(emptyDraft(field), typed));
    expect(result.ok ? [] : result.problems.map((problem) => problem.message.replace(/^\w+ /, ""))).toEqual(words);
    expect(valueProblems(field, wrong).map((problem) => problem.message.replace(/^\S+ /, ""))).toEqual(words);
    expect(valueProblems(field, { zip: "10115", code: "abc" })).toEqual([]);
    expect(valueProblems(field, { code: "abcde" }).map((problem) => problem.message)).toEqual(["/code must have at most 4 characters; it has 5."]);
  });

  it("remarks on a format and holds nothing back for it: the agent's code says what it takes for a date", () => {
    const formats = { day: "date", at: "date-time", mail: "email", page: "uri", id: "uuid", odd: "colour" };
    const field = of(Object.fromEntries(Object.entries(formats).map(([key, format]) => [key, { type: "string", format }])));
    // A day alone is a date and time for Pydantic.
    const loose = { day: "tomorrow", at: "2026-03-31", mail: "nora", page: "example.com", id: "7", odd: "x" };
    const typed = type(emptyDraft(field), Object.fromEntries(Object.entries(loose).map(([key, value]) => [`/${key}`, value])));
    expect(formValue(field, typed)).toEqual({ ok: true, value: loose });
    expect(valueProblems(field, loose)).toEqual([]);
    expect(valueRemarks(field, loose)).toEqual([
      "/day does not look like a date, for example 2026-03-31.", "/at does not look like a date and time, for example 2026-03-31T09:30:00Z.",
      "/mail does not look like an email address, for example name@example.com.", "/page does not look like a whole address, for example https://example.com/page.",
      "/id does not look like a UUID, for example 123e4567-e89b-12d3-a456-426614174000."
    ]);
    const right = { day: "2026-12-26", at: "2026-12-26T09:30:00+01:00", mail: "nora@example.com", page: "https://example.com", id: "123e4567-e89b-12d3-a456-426614174000" };
    expect(valueRemarks(field, right)).toEqual([]);
    expect(formatRemark({ format: "date" }, "2026-02-30")).toBe("does not look like a date, for example 2026-03-31");
    expect(formatRemark({ format: "date" }, "")).toBeUndefined();
    const list = of({ days: { type: "array", items: { type: "string", format: "date" } } });
    expect(valueRemarks(list, { days: ["2026-12-26", "soon"] })).toEqual(["/days/1 does not look like a date, for example 2026-03-31."]);
  });

  it("leaves out an optional group nobody touched, whatever it needs", () => {
    const field = of({ name: text, address: { type: "object", properties: { street: text, city: text }, required: ["street"] } }, ["name"]);
    expect(formValue(field, type(emptyDraft(field), { "/name": "Ada" }))).toEqual({ ok: true, value: { name: "Ada" } });
    expect(formValue(field, type(emptyDraft(field), { "/name": "Ada", "/address/city": "Bonn" }))).toEqual({ ok: false, problems: [{ path: "/address/street", message: "Fill in street." }] });
  });

  it("has no form when the input as a whole has no control", () => {
    expect(formFromSchema({ oneOf: [{ type: "string" }, { type: "number" }] }, true)).toEqual({ ok: false, reason: "uses oneOf" });
  });
});

describe("long text", () => {
  it("is a multi-line box when its maxLength is over 120 (a note keeps its lines), else one line", () => {
    expect(formFromSchema({ type: "string", maxLength: 2000 })).toMatchObject({ ok: true, field: { kind: "text", multiline: true } });
    expect(formFromSchema({ type: "string", maxLength: 64 })).toMatchObject({ ok: true, field: { kind: "text", multiline: false } });
    expect(formFromSchema({ type: "string" })).toMatchObject({ ok: true, field: { kind: "text", multiline: false } });
  });
});
