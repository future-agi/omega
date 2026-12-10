import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as protocol from "./index.js";
import * as browser from "./client/index.js";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";
import { studioOpenApiDocument } from "./conformance/openapi.js";

const now = "2026-05-10T00:00:00.000Z";
const yesterday = "2026-05-09T00:00:00.000Z";
const query = (params: URLSearchParams) => protocol.parseStudioRunAnalyticsQuery(params, now);
function fixture() {
  const raw: unknown = JSON.parse(readFileSync(new URL("../fixtures/run-analytics.json", import.meta.url), "utf8"));
  const answer = protocol.parseStudioRunAnalytics(raw);
  expect(answer).toEqual(raw);
  return answer;
}

function refused(params: URLSearchParams, fields: string[]) {
  let error: unknown;
  try { query(params); } catch (caught) { error = caught; }
  expect(error, params.toString()).toBeInstanceOf(protocol.StudioProtocolError);
  expect(error).toMatchObject({ status: 400 });
  expect(fields).toContain((error as protocol.StudioProtocolError).details?.field);
}

describe("run analytics query", () => {
  it("defaults to the 24 hours ending at the supplied until or clock", () => {
    expect(query(new URLSearchParams())).toEqual({ since: yesterday, until: now, bucket: "hour", by: null });
    expect(query(new URLSearchParams({ until: yesterday }))).toEqual({ since: "2026-05-08T00:00:00.000Z", until: yesterday, bucket: "hour", by: null });
  });

  it("accepts zoned ISO bounds and the supported buckets and groups", () => {
    for (const bucket of ["5m", "hour", "day"]) for (const by of ["entry", "status", "model"]) {
      const result = query(new URLSearchParams({ since: "2026-05-09T02:00:00+02:00", until: now, bucket, by }));
      expect(new Date(result.since).toISOString()).toBe(yesterday);
      expect(result).toMatchObject({ until: now, bucket, by });
    }
  });

  it("reports the offending field for invalid, repeated and unknown parameters", () => {
    for (const field of ["since", "until"]) for (const text of ["2026", "12", "2026-05-09T12:00:00"]) {
      refused(new URLSearchParams({ [field]: text }), [field]);
    }
    for (const [field, value] of Object.entries({ since: yesterday, until: now, bucket: "day", by: "status" })) {
      refused(new URLSearchParams([[field, value], [field, value]]), [field]);
    }
    for (const [field, value] of Object.entries({ bucket: "week", by: "thread", extra: "1" })) {
      refused(new URLSearchParams({ [field]: value }), [field]);
    }
    for (const since of [now, "2026-05-11T00:00:00Z"]) refused(new URLSearchParams({ since, until: now }), ["since", "until"]);
  });

  it("accepts exactly 1000 aligned buckets and refuses a window one millisecond longer", () => {
    expect(protocol.STUDIO_RUN_ANALYTICS_MAX_BUCKETS).toBe(1000);
    const params = (extra: number) => new URLSearchParams({ since: now, until: new Date(Date.parse(now) + 1000 * 300_000 + extra).toISOString(), bucket: "5m" });
    expect(query(params(0)).bucket).toBe("5m");
    refused(params(1), ["since", "until", "bucket"]);
  });
});

// Each row: the decoded query value, whether the parser accepts it, whether the OpenAPI pattern matches it.
// The pattern checks syntax and field ranges; only the calendar check (February 30) is the parser's alone.
const bounds: readonly [string, boolean, boolean][] = [
  ["2026-05-09T12:00:00Z", true, true], ["2026-05-09T12:00:00.5Z", true, true], ["2026-05-09T12:00:00.123Z", true, true],
  ["2026-05-09T12:00:00.123000Z", true, true], ["2026-05-09T12:00:00+02:00", true, true], ["2026-05-09T12:00:00-23:59", true, true],
  ["2026-05-09T24:00:00Z", false, false], ["2024-02-29T00:00:00Z", true, true], ["0000-01-01T00:00:00Z", true, true],
  ["2026-05-09t12:00:00Z", false, false], ["2026-05-09T12:00:00z", false, false], ["2026-05-09T12:00:00.1234Z", false, false],
  ["2026-05-09T12:00:00.Z", false, false], ["2026-05-09T23:59:60Z", false, false], ["2026-05-09T23:60:00Z", false, false],
  ["2026-05-09T24:00:01Z", false, false], ["2026-05-09T24:00:00.5Z", false, false], ["2026-05-09T12:00:00 02:00", false, false], ["2026-05-09T12:00:00+24:00", false, false],
  ["2026-05-09T12:00:00+0200", false, false], ["2026-05-09T12:00:00", false, false], ["2026-05-09T12:00Z", false, false],
  ["2026-13-01T00:00:00Z", false, false], ["2026-01-32T00:00:00Z", false, false], ["2026-05-09 12:00:00Z", false, false],
  ["2026-02-30T00:00:00Z", false, true], ["2026-02-29T00:00:00Z", false, true]
];

describe("run analytics bound format", () => {
  type Param = { name: string; schema: { type: string; format: string; pattern?: string } };
  const parameters = (studioOpenApiDocument().paths as Record<string, { get: { parameters: Param[] } }>)["/studio/v1/runs/analytics"]!.get.parameters;

  it.each(["since", "until"])("the OpenAPI %s pattern and the parser agree on accepted and rejected bounds", (name) => {
    const pattern = parameters.find((p) => p.name === name)?.schema.pattern;
    expect(pattern).toBeTypeOf("string");
    // Only the format refusal counts here; a well-formed bound may still make an empty or oversized window.
    const accepts = (value: string) => {
      try { query(new URLSearchParams({ [name]: value })); } catch (error) {
        return !(error instanceof protocol.StudioProtocolError && error.details?.field === name && /ISO instant|millisecond|Hour 24|Encode \+/.test(error.message));
      }
      return true;
    };
    expect(bounds.map(([value]) => [value, accepts(value), new RegExp(pattern!, "u").test(value)])).toEqual(bounds);
  });

  it("needs '+' encoded as %2B: a bare '+' decodes to a space and is refused", () => {
    expect(query(new URLSearchParams("since=2026-05-09T02:00:00%2B02:00")).since).toBe(yesterday);
    refused(new URLSearchParams("since=2026-05-09T02:00:00+02:00"), ["since"]);
  });
});

describe("run analytics answer", () => {
  it("declares latency.timed a count: null is refused", () => {
    const answer = fixture();
    const slice = STUDIO_COMPONENT_SCHEMAS.StudioRunAnalyticsSlice as { properties: { latency: { properties: Record<string, unknown> } } };
    expect(slice.properties.latency.properties.timed).toEqual({ type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
    const { total } = answer;
    const untimed = { ...total, latency: { timed: null, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null } };
    expect(() => protocol.parseStudioRunAnalytics({ ...answer, total: untimed })).toThrow(protocol.StudioProtocolError);
  });

  it("rejects unexpected or missing keys, invalid counts, status records, rates and percentile order", () => {
    const answer = fixture();
    const { total, buckets } = answer;
    const { succeeded: _status, ...incomplete } = total.statuses;
    const { unreadable: _unreadable, ...missing } = answer;
    const { groupsCut: _groupsCut, ...withoutCut } = buckets[0]!;
    const invalid = [
      { ...answer, extra: true }, missing, { ...answer, buckets: [withoutCut, ...buckets.slice(1)] },
      ...[{ runs: -1 }, { statuses: incomplete }, { errorRate: -0.01 }, { errorRate: 1.01 },
        ...[[2, 1, 3, 4], [1, 3, 2, 4], [1, 2, 4, 3]].map(([p50Ms, p95Ms, p99Ms, maxMs]) => ({ latency: { ...total.latency, p50Ms, p95Ms, p99Ms, maxMs } }))
      ].map((change) => ({ ...answer, total: { ...total, ...change } }))
    ];
    for (const value of invalid) expect(() => protocol.parseStudioRunAnalytics(value)).toThrow(protocol.StudioProtocolError);
  });

  it("publishes a schema-valid two-entry fixture with additive bucket totals", () => {
    const answer = fixture();
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunAnalytics" }, answer, { components: { schemas: STUDIO_COMPONENT_SCHEMAS } })).toEqual([]);
    expect(answer).toMatchObject({ protocol: "studio-run-analytics/1", window: { bucket: "day", by: "entry" }, truncated: false });
    expect(protocol.STUDIO_RUN_ANALYTICS_CAPABILITY).toBe("run-analytics");
    expect(protocol.STUDIO_RUN_ANALYTICS_MAX_RUNS).toBe(5000);
    expect(protocol.STUDIO_RUN_ANALYTICS_MAX_FEEDBACK_KEYS).toBe(50);
    expect(protocol.STUDIO_RUN_ANALYTICS_MAX_GROUPS).toBe(100);
    expect(answer.buckets).toHaveLength(2);
    expect(new Set(answer.buckets.flatMap(b => b.groups.map(g => g.key))).size).toBe(2);
    expect(answer.total.feedback).toHaveLength(2);
    expect(answer.total.cost.pricedCalls).toBeGreaterThan(0);
    expect(answer.total.cost.unpricedCalls).toBeGreaterThan(0);
    for (const { total, groupsCut } of answer.buckets) {
      expect(groupsCut).toBe(false);
      expect(total.runs).toBe(Object.values(total.statuses).reduce((n, v) => n + v, 0));
    }
    const sum = (field: (s: typeof answer.total) => number) => answer.buckets.reduce((n, b) => n + field(b.total), 0);
    const { total } = answer;
    expect(total.runs).toBe(sum(s => s.runs));
    for (const status of protocol.STUDIO_RUN_STATS_STATUSES) expect(total.statuses[status]).toBe(sum(s => s.statuses[status]));
    for (const t of ["input", "output", "reasoning", "total"] as const) expect(total.tokens[t]).toBe(sum(s => s.tokens[t]));
    for (const c of ["pricedCalls", "unpricedCalls"] as const) expect(total.cost[c]).toBe(sum(s => s.cost[c]));
    expect(protocol.studioCostPico(total.cost.usd!)).toBe(sum(s => protocol.studioCostPico(s.cost.usd ?? 0)));
  });

  it("registers the literal Runs operation, its query, answer and guarded errors", () => {
    type Get = { operationId: string; tags: string[]; parameters: { in: string; name: string }[]; responses: Record<string, unknown> };
    const paths = studioOpenApiDocument().paths as Record<string, { get: Get }>;
    const get = paths["/studio/v1/runs/analytics"]?.get;
    expect(get).toMatchObject({ operationId: "getRunAnalytics", tags: ["Runs"] });
    expect(get!.parameters.map(p => `${p.in}:${p.name}`).sort()).toEqual(["query:bucket", "query:by", "query:since", "query:until", "query:zone"]);
    expect(get!.responses[200]).toMatchObject({ content: { "application/json": { schema: { $ref: "#/components/schemas/StudioRunAnalytics" } } } });
    expect(get!.responses[400]).toBeDefined();
    for (const code of [401, 403]) expect(get!.responses[code]).toEqual(paths["/studio/v1/runs/stats"]!.get.responses[code]);
  });

  it("exposes a browser client that sends the query and strictly parses its answer", async () => {
    const answer = fixture();
    const sent: [string, string][] = [];
    const send = async (method: string, path: string) => { sent.push([method, path]); return answer; };
    expect(await browser.getRunAnalytics({ send } as never, { bucket: "day", by: null })).toEqual(answer);
    expect(sent).toEqual([["GET", "/studio/v1/runs/analytics?bucket=day"]]);
    let body: unknown = answer;
    const seen: URL[] = [];
    const client = new browser.StudioClient({ baseUrl: "http://studio.invalid", token: "test", fetch: async url => {
      seen.push(new URL(url));
      return Response.json(body);
    } });
    const params = { since: yesterday, until: now, by: "entry", bucket: "day" } as const;
    expect(await client.getRunAnalytics(params)).toEqual(answer);
    expect(seen.map(url => url.pathname)).toEqual(["/studio/v1/runs/analytics"]);
    expect(Object.fromEntries(seen[0]!.searchParams)).toEqual(params);
    body = { ...answer, extra: true };
    await expect(client.getRunAnalytics(params)).rejects.toThrow(protocol.StudioProtocolError);
  });
});
