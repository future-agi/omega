// The caller `GET /studio/v1/info` names under omega serve: present, null, absent and over the cap. Deterministic schema checks.
import { describe, expect, it } from "vitest";
import { validateStudioJsonSchema } from "./json-schema.js";
import { studioOpenApiDocument } from "./openapi.js";

const document = studioOpenApiDocument({ mode: "serve" }) as unknown as { components: { schemas: Record<string, Record<string, unknown>> } };
const schema = document.components.schemas.StudioInfo!;
const info = (extra: Record<string, unknown>) => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1024, outputTruncationBytes: false }, ...extra
});
const problems = (value: unknown) => validateStudioJsonSchema(schema, value, document as unknown as Record<string, unknown>);

describe("the info document's timed clean-up", () => {
  const store = (retention: unknown) => info({ store: { kind: "sqlite", location: "/p/studio.sqlite", deletesRuns: true, retention } });
  const rule = { maxAgeDays: 30, maxBytes: 2 * 1024 ** 3 };
  it("accepts the rule, what was removed last, and null for a store that keeps everything", () => {
    for (const retention of [rule, { ...rule, removed: { at: "2026-06-01T12:00:00.000Z", runs: 880 } }, null]) expect(problems(store(retention))).toEqual([]);
  });
  it("refuses a rule without its age and a clean-up that removed nothing", () => {
    for (const retention of [{ maxBytes: 1 }, { ...rule, removed: { at: "2026-06-01T12:00:00.000Z", runs: 0 } }]) expect(problems(store(retention)).length).toBeGreaterThan(0);
  });
});

describe("the info document's caller", () => {
  it("accepts a named caller of each kind", () => {
    for (const kind of ["user", "key", "service"]) expect(problems(info({ caller: { name: "Ada", kind } }))).toEqual([]);
  });
  it("accepts a null caller and an absent one", () => {
    expect(problems(info({ caller: null }))).toEqual([]);
    expect(problems(info({}))).toEqual([]);
  });
  it("accepts a name of exactly 64 characters and refuses 65", () => {
    expect(problems(info({ caller: { name: "a".repeat(64), kind: "user" } }))).toEqual([]);
    expect(problems(info({ caller: { name: "a".repeat(65), kind: "user" } })).length).toBeGreaterThan(0);
  });
  it("refuses an empty name, an unknown kind and an extra field", () => {
    expect(problems(info({ caller: { name: "", kind: "user" } })).length).toBeGreaterThan(0);
    expect(problems(info({ caller: { name: "Ada", kind: "admin" } })).length).toBeGreaterThan(0);
    expect(problems(info({ caller: { name: "Ada", kind: "user", email: "a@b.c" } })).length).toBeGreaterThan(0);
  });
});
