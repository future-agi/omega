import { describe, expect, it } from "vitest";
import {
  STUDIO_EVALUATORS_PROTOCOL, STUDIO_EVALUATOR_NAME_PATTERN, STUDIO_EVALUATOR_JUDGE_MAX_BYTES,
  STUDIO_EVALUATOR_ERROR_CODES, StudioEvaluatorError, parseStudioEvaluatorName,
  parseStudioEvaluatorCreateRequest, parseStudioEvaluatorVersion, parseStudioEvaluatorList, studioEvaluatorJudgeKey,
  parseStudioEvaluatorDeleted, type StudioEvaluatorDeleted
} from "./evaluator-registry.js";
import { STUDIO_EXPERIMENT_JUDGE_KINDS, type StudioExperimentEvaluator } from "./experiment.js";
import * as publicProtocol from "./index.js";
import * as publicClient from "./client/index.js";

const request = { name: "answer-check", judge: { kind: "output.contains", params: { text: "hello" } } } as const;
const version = { ...request, version: 1, createdAt: "2026-11-16T12:00:00.000Z" };
function refusal(fn: () => unknown): StudioEvaluatorError {
  try { fn(); } catch (error) { return error as StudioEvaluatorError; }
  throw new Error("expected evaluator refusal");
}
function invalid(value: unknown, path: string): void {
  expect(refusal(() => parseStudioEvaluatorCreateRequest(value)))
    .toMatchObject({ code: "invalid_evaluator", status: 400, details: { path } });
}

describe("evaluator deletion wire contract", () => {
  const deleted: StudioEvaluatorDeleted = { protocol: STUDIO_EVALUATORS_PROTOCOL, evaluator: "answer-check", versions: 2 };

  it("exports and parses the exact deletion body with a positive safe version count", () => {
    expect(publicProtocol.parseStudioEvaluatorDeleted).toBe(parseStudioEvaluatorDeleted);
    expect(publicClient.parseStudioEvaluatorDeleted).toBe(parseStudioEvaluatorDeleted);
    expect(parseStudioEvaluatorDeleted(deleted)).toEqual(deleted);
    for (const versions of [1, Number.MAX_SAFE_INTEGER]) {
      expect(parseStudioEvaluatorDeleted({ ...deleted, versions })).toEqual({ ...deleted, versions });
    }
    expect(parseStudioEvaluatorDeleted(Object.assign(Object.create(null), deleted))).toEqual(deleted);
  });

  it("rejects missing, extra and malformed deletion fields without coercion", () => {
    for (const versions of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "2", null, undefined]) {
      expect(refusal(() => parseStudioEvaluatorDeleted({ ...deleted, versions })))
        .toMatchObject({ code: "invalid_evaluator", details: { path: "$.versions" } });
    }
    for (const protocol of [0, 2, "1", null, undefined]) {
      expect(refusal(() => parseStudioEvaluatorDeleted({ ...deleted, protocol })))
        .toMatchObject({ code: "invalid_evaluator", details: { path: "$.protocol" } });
    }
    for (const evaluator of ["", "Bad.Name", "answer-check\n", 1, null, undefined]) {
      expect(refusal(() => parseStudioEvaluatorDeleted({ ...deleted, evaluator })))
        .toMatchObject({ code: "invalid_evaluator", details: { path: "$.evaluator" } });
    }
    for (const value of [null, [], {}, { evaluator: deleted.evaluator, versions: 2 },
      { protocol: deleted.protocol, versions: 2 }, { protocol: deleted.protocol, evaluator: deleted.evaluator },
      { ...deleted, extra: true }]) expect(() => parseStudioEvaluatorDeleted(value)).toThrow();
  });

  it("rejects inherited deletion fields and accessors without invoking them", () => {
    expect(() => parseStudioEvaluatorDeleted(Object.create(deleted))).toThrow();
    for (const key of ["protocol", "evaluator", "versions"] as const) {
      const inherited = Object.assign(Object.create({ [key]: deleted[key] }), deleted);
      delete inherited[key];
      expect(() => parseStudioEvaluatorDeleted(inherited)).toThrow();
      let reads = 0;
      const accessor = Object.defineProperty({ ...deleted }, key, {
        enumerable: true, get: () => { reads++; return deleted[key]; }
      });
      expect(() => parseStudioEvaluatorDeleted(accessor)).toThrow();
      expect(reads).toBe(0);
    }
  });
});

describe("named evaluator registry wire contract", () => {
  it("exports protocol, byte cap, four codes and both public entry points", () => {
    expect(STUDIO_EVALUATORS_PROTOCOL).toBe(1);
    expect(STUDIO_EVALUATOR_JUDGE_MAX_BYTES).toBe(65536);
    expect(STUDIO_EVALUATOR_ERROR_CODES).toEqual([
      "invalid_evaluator", "evaluator_not_found", "version_not_found", "payload_too_large"
    ]);
    expect(publicProtocol.parseStudioEvaluatorCreateRequest).toBe(parseStudioEvaluatorCreateRequest);
    expect(publicClient.studioEvaluatorJudgeKey).toBe(studioEvaluatorJudgeKey);
    const error = refusal(() => parseStudioEvaluatorName("Bad"));
    expect(JSON.parse(JSON.stringify(error))).toEqual({ error: { code: "invalid_evaluator", message: error.message } });
  });

  it("accepts and refuses exactly the CLI name rule, including trailing newlines", () => {
    const cliName = /^[a-z][a-z0-9-]{0,39}(?![\s\S])/;
    const names = ["a", "a-", "answer-2", "a".repeat(40), "a".repeat(41), "", "A", "2a", "a_b", "a/b", "a.b", " a", "a ", "a\n", "a\r\n", "a ", "é", "a\0"];
    for (const name of names) {
      expect(STUDIO_EVALUATOR_NAME_PATTERN.test(name), JSON.stringify(name)).toBe(cliName.test(name));
      if (cliName.test(name)) expect(parseStudioEvaluatorName(name)).toBe(name);
      else expect(refusal(() => parseStudioEvaluatorName(name))).toMatchObject({ code: "invalid_evaluator" });
    }
    for (const value of [null, 1, {}, undefined]) expect(() => parseStudioEvaluatorName(value)).toThrow();
  });

  it.each(STUDIO_EXPERIMENT_JUDGE_KINDS)("reuses the experiment evaluator parser for %s", (kind) => {
    const value = { name: "check", judge: { kind, id: "judge", weight: 0, threshold: 0.5, required: false, params: { nested: [1, true, null, "é"] } }, description: "A readable description" };
    expect(parseStudioEvaluatorCreateRequest(value)).toEqual(value);
  });

  it("rejects unknown keys, invalid experiment fields and nonfinite JSON with a path", () => {
    invalid({ ...request, extra: true }, "$.extra");
    invalid({ ...request, judge: { kind: "workflow.status", extra: true } }, "$.judge.extra");
    invalid({ ...request, judge: { kind: "trace.includes" } }, "$.judge.kind");
    invalid({ ...request, judge: {} }, "$.judge.kind");
    invalid({ name: "check" }, "$.judge");
    for (const [key, value] of [["id", ""], ["weight", -1], ["threshold", 2], ["required", "yes"], ["params", []]] as const) {
      invalid({ ...request, judge: { kind: "workflow.status", [key]: value } }, `$.judge.${key}`);
    }
    for (const value of [NaN, Infinity, -Infinity]) {
      invalid({ ...request, judge: { kind: "workflow.status", weight: value } }, "$.judge.weight");
      invalid({ ...request, judge: { kind: "workflow.status", params: { nested: [value] } } }, "$.judge.params.nested[0]");
    }
    invalid({ ...request, judge: { kind: "workflow.status", params: { absent: undefined } } }, "$.judge.params.absent");
    invalid({ ...request, judge: { kind: "workflow.status", params: { integer: 1n } } }, "$.judge.params.integer");
  });

  it("refuses inherited fields and accessors without reading them, and accepts null-prototype data", () => {
    invalid(Object.assign(Object.create({ name: "check" }), { judge: request.judge }), "$");
    invalid({ ...request, judge: Object.create({ kind: "workflow.status" }) }, "$.judge");
    invalid({ ...request, judge: { kind: "workflow.status", params: Object.create({ hidden: true }) } }, "$.judge.params");
    let reads = 0;
    const judge = Object.defineProperty({}, "kind", { enumerable: true, get: () => { reads++; return "workflow.status"; } });
    invalid({ ...request, judge }, "$.judge.kind");
    expect(reads).toBe(0);
    const own = Object.assign(Object.create(null), { name: "check", judge: Object.assign(Object.create(null), { kind: "workflow.status" }) });
    expect(parseStudioEvaluatorCreateRequest(own)).toEqual({ name: "check", judge: { kind: "workflow.status" } });
    const params: Record<string, unknown> = {};
    params.loop = params;
    invalid({ ...request, judge: { kind: "workflow.status", params } }, "$.judge.params.loop");
    invalid({ ...request, judge: { kind: "workflow.status", params: { list: Array(1) } } }, "$.judge.params.list[0]");
  });

  it("allows up to 500 printable Unicode characters and rejects control characters", () => {
    for (const description of ["", "x".repeat(500), "😀".repeat(500)]) {
      expect(parseStudioEvaluatorCreateRequest({ ...request, description }).description).toBe(description);
    }
    for (const description of ["x".repeat(501), "line\nnext", "tab\there", "bad\0", "bad\u007f", "bad\u0085", "line next", 42]) {
      invalid({ ...request, description }, "$.description");
    }
  });

  it("limits the judge JSON by UTF-8 bytes, including nested values and escaped text", () => {
    const judge = { kind: "output.contains" as const, params: { text: "" } };
    const overhead = new TextEncoder().encode(JSON.stringify(judge)).length;
    const exact = { ...judge, params: { text: "a".repeat(65536 - overhead) } };
    expect(parseStudioEvaluatorCreateRequest({ name: "check", judge: exact }).judge).toEqual(exact);
    for (const text of [exact.params.text + "a", "é".repeat(32768), "\n".repeat(32768)]) {
      expect(refusal(() => parseStudioEvaluatorCreateRequest({ name: "check", judge: { ...judge, params: { text } } })))
        .toMatchObject({ code: "payload_too_large", status: 413, details: { path: "$.judge" } });
    }
  });

  it("parses versions with positive safe integers and ISO timestamps", () => {
    expect(parseStudioEvaluatorVersion(version)).toEqual(version);
    expect(parseStudioEvaluatorVersion({ ...version, createdAt: "2026-11-16T12:00:00+00:00", version: Number.MAX_SAFE_INTEGER })).toMatchObject({ version: Number.MAX_SAFE_INTEGER });
    for (const number of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1"]) {
      expect(refusal(() => parseStudioEvaluatorVersion({ ...version, version: number })).details).toEqual({ path: "$.version" });
    }
    for (const createdAt of ["yesterday", "2026-11-16", "2026-02-30T12:00:00.000Z", "2026-11-16T25:00:00Z", 0]) {
      expect(refusal(() => parseStudioEvaluatorVersion({ ...version, createdAt })).details).toEqual({ path: "$.createdAt" });
    }
    expect(() => parseStudioEvaluatorVersion({ ...version, extra: true })).toThrow();
    expect(() => parseStudioEvaluatorVersion({ ...version, judge: { kind: "unknown" } })).toThrow();
    expect(() => parseStudioEvaluatorCreateRequest(version)).toThrow();
  });

  it("parses paginated lists of latest versions, not duplicate names or impossible totals", () => {
    const list = { evaluators: [version, { ...version, name: "other", version: 3 }], total: 10 };
    expect(parseStudioEvaluatorList(list)).toEqual(list);
    expect(parseStudioEvaluatorList({ evaluators: [], total: 0 })).toEqual({ evaluators: [], total: 0 });
    for (const value of [
      { evaluators: [version], total: 0 }, { evaluators: [], total: -1 }, { evaluators: [], total: 1.5 },
      { evaluators: [], total: Infinity }, { evaluators: [], total: Number.MAX_SAFE_INTEGER + 1 },
      { evaluators: [version, { ...version, version: 2 }], total: 2 }, { evaluators: {}, total: 0 },
      { evaluators: [{ ...version, version: 0 }], total: 1 }, { evaluators: [], total: 0, extra: true },
      Object.create({ evaluators: [], total: 0 })
    ]) expect(() => parseStudioEvaluatorList(value)).toThrow();
  });

  it("matches the CLI structural key, ignoring key order but distinguishing every value", () => {
    expect(studioEvaluatorJudgeKey({ kind: "output.exact" })).toBe("object{107.105.110.100=string:111.117.116.112.117.116.46.101.120.97.99.116}");
    const first: StudioExperimentEvaluator = { kind: "output.exact", params: { b: [1, "1"], a: { y: false, x: null } } };
    const reordered: StudioExperimentEvaluator = { params: { a: { x: null, y: false }, b: [1, "1"] }, kind: "output.exact" };
    expect(studioEvaluatorJudgeKey(first)).toBe(studioEvaluatorJudgeKey(reordered));
    const variants: StudioExperimentEvaluator[] = [
      { ...first, kind: "output.contains" }, { ...first, id: "new" }, { ...first, weight: 2 },
      { ...first, required: false }, { ...first, threshold: 0.5 },
      { ...first, params: { b: ["1", 1], a: { y: false, x: null } } },
      { ...first, params: { b: [1, "1"], a: { y: true, x: null } } }
    ];
    for (const changed of variants) expect(studioEvaluatorJudgeKey(changed)).not.toBe(studioEvaluatorJudgeKey(first));
    expect(studioEvaluatorJudgeKey({ kind: "output.exact", params: { value: { a: 1 } } }))
      .not.toBe(studioEvaluatorJudgeKey({ kind: "output.exact", params: { value: [["a", 1]] } }));
    let calls = 0;
    const inherited = Object.assign(Object.create({ toJSON: () => { calls++; return "changed"; }, ignored: 1 }), { ...first });
    expect(studioEvaluatorJudgeKey(inherited)).toBe(studioEvaluatorJudgeKey(first));
    expect(calls).toBe(0);
  });
});

describe("named evaluator registry nesting bound", () => {
  it("refuses a judge nested deeper than the bound with invalid_evaluator, not a stack overflow", () => {
    let nested: unknown = null;
    for (let i = 0; i < 20_000; i += 1) nested = [nested];
    const deep = { name: "deep-check", judge: { kind: "output.contains", params: { text: "x", nested } } };
    const error = refusal(() => parseStudioEvaluatorCreateRequest(deep));
    expect(error).toBeInstanceOf(StudioEvaluatorError);
    expect(error).toMatchObject({ code: "invalid_evaluator", status: 400 });
  });

  it("accepts nesting up to the bound", () => {
    let nested: unknown = "leaf";
    for (let i = 0; i < 20; i += 1) nested = [nested];
    const shallow = { name: "shallow-check", judge: { kind: "output.contains", params: { text: "x", nested } } };
    expect(parseStudioEvaluatorCreateRequest(shallow).name).toBe("shallow-check");
  });
});

describe("named evaluator security and regex validation", () => {
  it("refuses mcpServers inside judge.params with 400 mcp_servers_not_allowed", () => {
    for (const payload of [
      { name: "mcp-check", judge: { kind: "output.contains", params: { text: "a", mcpServers: { x: 1 } } } },
      { name: "mcp-check", judge: { kind: "output.contains", params: { nested: { mcp_servers: [] } } } },
      { name: "mcp-check", judge: { kind: "output.contains", params: { tool: { type: "mcp", server_url: "https://example.invalid" } } } }
    ]) {
      expect(() => parseStudioEvaluatorCreateRequest(payload)).toThrowError(
        expect.objectContaining({ code: "mcp_servers_not_allowed", status: 400 })
      );
    }
  });

  it("refuses syntactically invalid output.regex pattern or flags with 400 invalid_evaluator", () => {
    expect(parseStudioEvaluatorCreateRequest({
      name: "valid-regex", judge: { kind: "output.regex", params: { pattern: "^ok\\d+$", flags: "i" } }
    }).name).toBe("valid-regex");
    invalid({ name: "bad-regex", judge: { kind: "output.regex", params: { pattern: "[unclosed" } } }, "$.judge.params.pattern");
    invalid({ name: "bad-regex", judge: { kind: "output.regex", params: { pattern: "(" } } }, "$.judge.params.pattern");
    invalid({ name: "bad-regex", judge: { kind: "output.regex", params: { pattern: 123 } } }, "$.judge.params.pattern");
    invalid({ name: "bad-regex", judge: { kind: "output.regex", params: { pattern: "ok", flags: "xyz" } } }, "$.judge.params.flags");
    invalid({ name: "bad-regex", judge: { kind: "output.regex", params: { pattern: "ok", flags: 1 } } }, "$.judge.params.flags");
  });
});
