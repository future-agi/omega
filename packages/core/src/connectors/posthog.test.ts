import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as PostHogModule from "./posthog.js";
import type { PostHogFetch, PostHogToolName, PostHogToolsOptions } from "./posthog.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let posthog: typeof PostHogModule;
beforeEach(async () => {
  posthog ??= await import("./posthog.js");
});

const TOKEN = "fixture-posthog-token";
const PROJECT_KEY = "fixture-posthog-project-key";
const API = "https://us.posthog.com/api";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal;
  readonly redirect: string | undefined;
}

function fakeFetch(reply: (request: Recorded) => { status?: number; json?: unknown; text?: string } = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: PostHogFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      signal: init.signal,
      redirect: init.redirect
    };
    requests.push(request);
    const answer = reply(request);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;
const BASE = { apiKey: TOKEN, projectId: "1001", projectApiKey: PROJECT_KEY } as const;

function tools(options: Partial<PostHogToolsOptions> & { fetch: PostHogFetch }): Map<string, ToolDefinition> {
  return new Map(posthog.createPostHogTools({ ...BASE, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: PostHogToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: PostHogToolName[] = ["posthog_query", "posthog_list_insights", "posthog_get_insight", "posthog_list_feature_flags", "posthog_get_person"];
const WRITE_TOOLS: PostHogToolName[] = ["posthog_capture_event", "posthog_update_feature_flag"];
const DELETE_TOOLS: PostHogToolName[] = ["posthog_delete_person"];
const names = (map: Map<string, ToolDefinition>) => [...map.keys()].sort();

function flags(count: number, from = 1) {
  return Array.from({ length: count }, (_, i) => ({ id: from + i, key: `flag-${from + i}`, name: `Flag ${from + i}`, active: true, created_at: "2026-01-01T00:00:00Z", filters: { groups: [{ rollout_percentage: 50, properties: [] }] } }));
}

describe("createPostHogTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect(names(tools({ fetch }))).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect(names(tools({ fetch, allowDelete: false }))).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect(names(tools({ fetch, readOnly: true }))).toEqual([...READ_TOOLS].sort());
    expect(names(tools({ fetch, readOnly: true, allowDelete: true }))).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => posthog.createPostHogTools({ projectId: "1001" })).toThrow(TypeError);
    expect(() => posthog.createPostHogTools({ projectId: "1001", apiKey: TOKEN, getApiKey: () => TOKEN })).toThrow(/exactly one/);
    expect(() => posthog.createPostHogTools({ projectId: "1001", apiKey: "" })).toThrow(TypeError);
    expect(() => posthog.createPostHogTools({ projectId: "1001", apiKey: "has space" })).toThrow(TypeError);
    expect(() => posthog.createPostHogTools({ apiKey: TOKEN } as PostHogToolsOptions)).toThrow(TypeError);
    expect(() => posthog.createPostHogTools({ apiKey: TOKEN, projectId: "10/01" })).toThrow(TypeError);
    for (const options of [{ ...BASE, maxResults: 0 }, { ...BASE, host: `${TOKEN}` }, { ...BASE, apiKey: `${TOKEN}\n` }]) {
      try {
        posthog.createPostHogTools(options as PostHogToolsOptions);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(TOKEN);
      }
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    for (const key of ["readOnly", "allowDelete", "includeEmail"] as const) {
      for (const value of ["false", "true", 0, 1, null, {}]) {
        expect(() => posthog.createPostHogTools({ ...BASE, [key]: value } as unknown as PostHogToolsOptions), `${key}=${String(value)}`).toThrow(TypeError);
      }
      expect(() => posthog.createPostHogTools({ ...BASE, [key]: true })).not.toThrow();
      expect(() => posthog.createPostHogTools({ ...BASE, [key]: false })).not.toThrow();
    }
    for (const timeoutMs of [0, -1, 1.5, Number.NaN, Infinity, 2147483648, "50", null]) {
      expect(() => posthog.createPostHogTools({ ...BASE, timeoutMs } as unknown as PostHogToolsOptions), String(timeoutMs)).toThrow(TypeError);
    }
    expect(() => posthog.createPostHogTools({ ...BASE, timeoutMs: 1 })).not.toThrow();
    expect(() => posthog.createPostHogTools({ ...BASE, timeoutMs: 2147483647 })).not.toThrow();
    for (const maxResults of [0, 1.5, posthog.POSTHOG_MAX_RESULTS + 1, "5"]) {
      expect(() => posthog.createPostHogTools({ ...BASE, maxResults } as unknown as PostHogToolsOptions), String(maxResults)).toThrow(TypeError);
    }
    expect(() => posthog.createPostHogTools({ ...BASE, maxPages: 0 })).toThrow(TypeError);
  });

  it("refuses a host that is not an https origin", () => {
    for (const host of ["http://us.posthog.com", "https://us.posthog.com/api", "https://us.posthog.com/", "https://user:pw@us.posthog.com", "https://us.posthog.com?x=1", "https://us.posthog.com#x", "us.posthog.com", "", "ftp://x.example", 5, null]) {
      expect(() => posthog.createPostHogTools({ ...BASE, host } as unknown as PostHogToolsOptions), String(host)).toThrow(TypeError);
    }
    expect(() => posthog.createPostHogTools({ ...BASE, host: "https://eu.posthog.com" })).not.toThrow();
    expect(() => posthog.createPostHogTools({ ...BASE, host: "https://ph.internal.example:8443" })).not.toThrow();
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { results: [], next: null } }));
    const inherited = Object.create({ apiKey: TOKEN, projectId: "1001" }) as PostHogToolsOptions;
    expect(() => posthog.createPostHogTools(inherited)).toThrow(TypeError);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, host: "https://attacker.example", projectId: "9" }) as PostHogToolsOptions, { ...BASE, fetch });
    const map = new Map(posthog.createPostHogTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("posthog_delete_person")).toBe(true);
    await run(map, "posthog_list_feature_flags");
    expect(requests[0]!.url.origin).toBe("https://us.posthog.com");
    expect(requests[0]!.url.pathname).toBe("/api/projects/1001/feature_flags/");
    const input = Object.assign(Object.create({ search: "attacker" }) as JsonObject, {});
    await run(map, "posthog_list_insights", input);
    expect(requests[1]!.url.searchParams.get("search")).toBeNull();
    await expect(run(map, "posthog_get_insight", Object.create({ insightId: "5" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("root export", () => {
  it("createPostHogTools and PostHogToolError are exported from the @omega/core root", async () => {
    const root: Record<string, unknown> = { ...(await import("../index.js")) };
    expect(root.createPostHogTools).toBe(posthog.createPostHogTools);
    expect(root.PostHogToolError).toBe(posthog.PostHogToolError);
    expect(root.POSTHOG_MAX_RESULTS).toBe(posthog.POSTHOG_MAX_RESULTS);
  }, 60_000); // a cold import of the whole package root can pass 5 s on a loaded runner
});

describe("annotations", () => {
  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(annotations.destructive, name).toBeUndefined();
      expect(annotations.dataClasses, name).toBeInstanceOf(Array);
      expect(annotations.auth, name).toEqual([expect.objectContaining({ type: "http", scheme: "bearer" })]);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly, name).toBeUndefined();
      expect(annotations.approval, name).toBeUndefined();
      expect(["high", "critical"], name).toContain(annotations.risk);
    }
    expect(map.get("posthog_capture_event")!.annotations!.risk).toBe("high");
    expect(map.get("posthog_update_feature_flag")!.annotations!.risk).toBe("critical");
    expect(map.get("posthog_delete_person")!.annotations!.risk).toBe("critical");
  });
});

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: request.url.pathname.includes("/persons") ? { results: [{ id: 7, distinct_ids: ["u1"] }] } : { id: 5, short_id: "abc" } }));
    const map = tools({ fetch });
    const result = await run(map, "posthog_get_insight", { insightId: "5" });
    const request = requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.url.href).toBe(`${API}/projects/1001/insights/5/`);
    expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(request.redirect).toBe("manual");
    expect(request.url.href).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    await run(map, "posthog_get_person", { distinctId: "u1" });
    await run(map, "posthog_capture_event", { event: "signup", distinctId: "u1" });
    for (const r of requests) expect(r.url.origin).toBe("https://us.posthog.com");
    const capture = requests[2]!;
    expect(capture.headers.Authorization).toBeUndefined();
    expect(JSON.stringify(capture.body)).not.toContain(TOKEN);
    expect(capture.url.href).not.toContain(PROJECT_KEY);
    const eu = fakeFetch(() => ({ json: { results: [] } }));
    await run(tools({ fetch: eu.fetch, host: "https://eu.posthog.com" }), "posthog_list_feature_flags");
    expect(eu.requests[0]!.url.origin).toBe("https://eu.posthog.com");
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { results: [] } }));
    let n = 0;
    const map = new Map(posthog.createPostHogTools({ projectId: "1001", getApiKey: async () => `fixture-rotated-${++n}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "posthog_list_feature_flags");
    await run(map, "posthog_list_feature_flags");
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-rotated-1", "Bearer fixture-rotated-2"]);
    const failing = new Map(posthog.createPostHogTools({ projectId: "1001", getApiKey: () => { throw new Error(`vault said ${TOKEN}`); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "posthog_list_feature_flags").catch((e: unknown) => e) as PostHogModule.PostHogToolError;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(error.message).not.toContain(TOKEN);
    expect(requests).toHaveLength(2);
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.url.pathname === "/i/v0/e/") return { json: { status: 1 } };
      if (request.method === "DELETE") return { status: 204, text: "" };
      return { json: { id: 12, key: "new-checkout", name: "New checkout", active: false, filters: { groups: [{ rollout_percentage: 25 }] } } };
    });
    const map = tools({ fetch });
    const captured = await run(map, "posthog_capture_event", { event: "signup", distinctId: "user-1", properties: { plan: "pro", seats: 3, trial: true } });
    expect(requests[0]).toMatchObject({ method: "POST" });
    expect(requests[0]!.url.href).toBe("https://us.posthog.com/i/v0/e/");
    expect(requests[0]!.body).toEqual({ api_key: PROJECT_KEY, event: "signup", distinct_id: "user-1", properties: { plan: "pro", seats: 3, trial: true } });
    expect(captured).toEqual({ captured: true });
    const updated = await run(map, "posthog_update_feature_flag", { flagId: "12", active: false });
    expect(requests[1]!.method).toBe("PATCH");
    expect(requests[1]!.url.href).toBe(`${API}/projects/1001/feature_flags/12/`);
    expect(requests[1]!.headers["Content-Type"]).toBe("application/json");
    expect(requests[1]!.body).toEqual({ active: false });
    expect(updated).toMatchObject({ id: 12, key: "new-checkout", active: false, rolloutPercentage: 25 });
    await run(map, "posthog_update_feature_flag", { flagId: "12", active: true });
    expect(requests[2]!.body).toEqual({ active: true });
    const deleted = await run(map, "posthog_delete_person", { personId: "77" });
    expect(requests[3]!.method).toBe("DELETE");
    expect(requests[3]!.url.href).toBe(`${API}/projects/1001/persons/77/`);
    expect(requests[3]!.body).toBeUndefined();
    expect(deleted).toEqual({ deleted: true, personId: "77" });
    await expect(run(map, "posthog_update_feature_flag", { flagId: "12" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "posthog_update_feature_flag", { flagId: "12", rolloutPercentage: 101 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "posthog_update_feature_flag", { flagId: "12", active: "yes" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "posthog_capture_event", { event: "x", distinctId: "u", properties: { nested: { a: 1 } } })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "posthog_capture_event", { event: "", distinctId: "u" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(4);
    const noKey = fakeFetch();
    const bare = new Map(posthog.createPostHogTools({ apiKey: TOKEN, projectId: "1001", fetch: noKey.fetch }).map((tool) => [tool.name, tool]));
    await expect(run(bare, "posthog_capture_event", { event: "x", distinctId: "u" })).rejects.toMatchObject({ code: "credential_unavailable" });
    expect(noKey.requests).toHaveLength(0);
  });

  it("a rollout change reads the flag first and keeps its conditions, variants and payloads", async () => {
    const filters = {
      groups: [{ properties: [{ key: "plan", value: ["pro"], operator: "exact", type: "person" }], rollout_percentage: 10, variant: null }],
      multivariate: { variants: [{ key: "control", name: "Control", rollout_percentage: 50 }, { key: "test", name: "Test", rollout_percentage: 50 }] },
      payloads: { test: "{\"banner\":true}" },
      aggregation_group_type_index: null
    };
    const { fetch, requests } = fakeFetch(() => ({ json: { id: 12, key: "checkout-experiment", active: true, filters } }));
    const map = tools({ fetch });
    await run(map, "posthog_update_feature_flag", { flagId: "12", active: false, rolloutPercentage: 40 });
    expect(requests.map((r) => `${r.method} ${r.url.href}`)).toEqual([`GET ${API}/projects/1001/feature_flags/12/`, `PATCH ${API}/projects/1001/feature_flags/12/`]);
    expect(requests[1]!.body).toEqual({ active: false, filters: { ...filters, groups: [{ ...filters.groups[0], rollout_percentage: 40 }] } });

    const replies = [
      { id: 12, filters: { groups: [{ properties: [], rollout_percentage: 10 }, { properties: [], rollout_percentage: 20 }] } },
      { id: 12, filters: { groups: [] } },
      { id: 12 }
    ];
    for (const reply of replies) {
      const flag = fakeFetch(() => ({ json: reply }));
      const error = await run(tools({ fetch: flag.fetch }), "posthog_update_feature_flag", { flagId: "12", active: false, rolloutPercentage: 40 }).catch((e: unknown) => e);
      expect(error, JSON.stringify(reply)).toMatchObject({ name: "PostHogToolError", code: "id" in reply && "filters" in reply ? "invalid_input" : "invalid_response" });
      expect(flag.requests.map((r) => r.method), JSON.stringify(reply)).toEqual(["GET"]);
    }
  });

  it("posthog_capture_event refuses PostHog system event names that start with a dollar sign, without calling PostHog", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { status: 1 } }));
    const map = tools({ fetch });
    for (const event of ["$merge_dangerously", "$identify", "$create_alias", "$set", "$delete"]) {
      await expect(run(map, "posthog_capture_event", { event, distinctId: "u1" }), event).rejects.toMatchObject({ name: "PostHogToolError", code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
  });
});

describe("paging", () => {
  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      const offset = Number(request.url.searchParams.get("offset") ?? "0");
      return { json: { count: 100, results: flags(2, offset + 1), next: `https://us.posthog.com/api/projects/1001/feature_flags/?limit=2&offset=${offset + 2}` } };
    });
    const byResults = await run(tools({ fetch, maxResults: 5 }), "posthog_list_feature_flags") as { results: JsonObject[]; truncated: boolean };
    expect(byResults.results.map((r) => r.id)).toEqual([1, 2, 3, 4, 5]);
    expect(byResults.truncated).toBe(true);
    expect(requests).toHaveLength(3);
    expect(requests.map((r) => r.headers.Authorization)).toEqual(Array(3).fill(`Bearer ${TOKEN}`));
    requests.length = 0;
    const byPages = await run(tools({ fetch, maxResults: 100, maxPages: 2 }), "posthog_list_feature_flags") as { results: JsonObject[]; truncated: boolean };
    expect(byPages.results).toHaveLength(4);
    expect(byPages.truncated).toBe(true);
    expect(requests).toHaveLength(2);
    requests.length = 0;
    const defaults = await run(tools({ fetch, maxResults: 100 }), "posthog_list_feature_flags");
    expect(requests).toHaveLength(10);
    expect(defaults).toMatchObject({ truncated: true });
    const last = fakeFetch((request) => ({ json: request.url.searchParams.has("offset") ? { results: flags(1, 3), next: null } : { results: flags(2), next: `${API}/projects/1001/feature_flags/?offset=2` } }));
    const done = await run(tools({ fetch: last.fetch }), "posthog_list_feature_flags") as { results: JsonObject[]; truncated: boolean };
    expect(done.results).toHaveLength(3);
    expect(done.truncated).toBe(false);
  });

  it("refuses a next page link on another origin", async () => {
    for (const next of ["https://attacker.example/api/projects/1001/feature_flags/?offset=2", "http://us.posthog.com/api/projects/1001/feature_flags/?offset=2", "https://us.posthog.com.attacker.example/x", "https://us.posthog.com:8443/x", "//attacker.example/x", "not a url"]) {
      const { fetch, requests } = fakeFetch(() => ({ json: { results: flags(1), next } }));
      const error = await run(tools({ fetch }), "posthog_list_feature_flags").catch((e: unknown) => e);
      expect(error, next).toMatchObject({ name: "PostHogToolError", code: "invalid_response" });
      expect(requests, next).toHaveLength(1);
    }
  });
});

describe("read tools", () => {
  it("read tools project compact JSON", async () => {
    const replies: Record<string, unknown> = {
      "/api/projects/1001/query/": { columns: ["day", "signups"], types: [["day", "Date"]], results: [["2026-01-01", 3], ["2026-01-02", 5], ["2026-01-03", 8]], hogql: "select ...", timings: [{ k: "x" }], clickhouse: "SELECT secret" },
      "/api/projects/1001/insights/": { results: [{ id: 5, short_id: "abc", name: "Signups", description: "d", created_at: "t1", last_modified_at: "t2", created_by: { email: "boss@example.com", id: 1 }, filters: { huge: "x" }, result: [1, 2], favorited: true, tags: ["growth"] }], next: null },
      "/api/projects/1001/insights/5/": { id: 5, short_id: "abc", name: "Signups", result: [{ data: [1, 2, 3] }], created_by: { email: "boss@example.com" }, filters: { huge: "x" }, last_refresh: "t3" },
      "/api/projects/1001/feature_flags/": { results: flags(1).map((f) => ({ ...f, created_by: { email: "boss@example.com" }, usage_dashboard: 4, experiment_set: [1] })), next: null },
      "/api/projects/1001/persons/": { results: [{ id: 7, uuid: "00000000-0000-0000-0000-000000000007", distinct_ids: ["u1", "u2"], created_at: "t0", properties: { email: "ada@example.com", plan: "pro", $os: "Linux", nested: { a: 1 }, long: "x".repeat(500) } }] }
    };
    const { fetch, requests } = fakeFetch((request) => ({ json: replies[request.url.pathname] }));
    const map = tools({ fetch, maxResults: 2 });
    const query = await run(map, "posthog_query", { hogql: "SELECT toDate(timestamp) AS day, count() AS signups FROM events GROUP BY day" }) as JsonObject;
    expect(requests[0]!.method).toBe("POST");
    expect(requests[0]!.body).toEqual({ query: { kind: "HogQLQuery", query: "SELECT toDate(timestamp) AS day, count() AS signups FROM events GROUP BY day" } });
    expect(query).toEqual({ columns: ["day", "signups"], rows: [["2026-01-01", 3], ["2026-01-02", 5]], truncated: true });
    const insights = await run(map, "posthog_list_insights", { search: "sign ups" }) as { results: JsonObject[] };
    expect(requests[1]!.url.searchParams.get("search")).toBe("sign ups");
    expect(insights.results[0]).toEqual({ id: 5, shortId: "abc", name: "Signups", description: "d", createdAt: "t1", lastModifiedAt: "t2", favorited: true, tags: ["growth"] });
    const insight = await run(map, "posthog_get_insight", { insightId: "5" }) as JsonObject;
    expect(insight).toMatchObject({ id: 5, shortId: "abc", name: "Signups", result: [{ data: [1, 2, 3] }] });
    const listed = await run(map, "posthog_list_feature_flags") as { results: JsonObject[]; truncated: boolean };
    expect(listed.results[0]).toEqual({ id: 1, key: "flag-1", name: "Flag 1", active: true, createdAt: "2026-01-01T00:00:00Z", rolloutPercentage: 50 });
    const person = await run(map, "posthog_get_person", { distinctId: "u1" }) as JsonObject;
    expect(requests[4]!.url.searchParams.get("distinct_id")).toBe("u1");
    expect(person).toEqual({ id: 7, uuid: "00000000-0000-0000-0000-000000000007", distinctIds: ["u1", "u2"], createdAt: "t0", properties: { plan: "pro", $os: "Linux" } });
    const withEmail = await run(tools({ fetch, includeEmail: true }), "posthog_get_person", { distinctId: "u1" }) as { properties: JsonObject };
    expect(withEmail.properties.email).toBe("ada@example.com");
    const text = JSON.stringify([query, insights, insight, listed, person]);
    for (const noise of ["boss@example.com", "huge", "SELECT secret", "timings", "ada@example.com", "xxxxxxxx"]) expect(text).not.toContain(noise);
  });

  it("posthog_query declares personal-data, and posthog_get_person leaves out distinct ids that hold an @ unless includeEmail", async () => {
    const { fetch } = fakeFetch(() => ({ json: { results: [{ id: 7, distinct_ids: ["ada@example.com", "u1"], properties: { email: "ada@example.com" } }] } }));
    expect(tools({ fetch }).get("posthog_query")!.annotations!.dataClasses).toContain("personal-data");
    const hidden = await run(tools({ fetch }), "posthog_get_person", { distinctId: "u1" }) as JsonObject;
    expect(hidden).toMatchObject({ distinctIds: ["u1"], properties: {} });
    expect(JSON.stringify(hidden)).not.toContain("ada@example.com");
    const shown = await run(tools({ fetch, includeEmail: true }), "posthog_get_person", { distinctId: "u1" }) as JsonObject;
    expect(shown.distinctIds).toEqual(["ada@example.com", "u1"]);
  });

  it("posthog_query marks the result truncated when PostHog answers hasMore", async () => {
    const { fetch } = fakeFetch(() => ({ json: { columns: ["n"], results: [[1], [2]], hasMore: true } }));
    const result = await run(tools({ fetch }), "posthog_query", { hogql: "SELECT n FROM numbers(2)" });
    expect(result).toEqual({ columns: ["n"], rows: [[1], [2]], truncated: true });
  });

  it("refuses an id or name that could change the request path, without calling PostHog", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const id of ["../persons", "5/../../6", "5?x=1", "5#x", "", " 5", "abc", "%2e%2e", "5".repeat(40), "5\n"]) {
      await expect(run(map, "posthog_get_insight", { insightId: id }), id).rejects.toMatchObject({ name: "PostHogToolError", code: "invalid_input" });
      await expect(run(map, "posthog_update_feature_flag", { flagId: id, active: true }), id).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const id of ["../1", "1/2", "1?x", "", "a b", "x".repeat(100)]) {
      await expect(run(map, "posthog_delete_person", { personId: id }), id).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "posthog_get_insight", { insightId: 5 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "posthog_get_person", { distinctId: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "posthog_get_person", { distinctId: "u".repeat(201) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "posthog_list_insights", { search: "s".repeat(501) })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
    await run(map, "posthog_get_person", { distinctId: "a&b=c/../d" }).catch(() => undefined);
    expect(requests[0]!.url.pathname).toBe("/api/projects/1001/persons/");
    expect(requests[0]!.url.searchParams.get("distinct_id")).toBe("a&b=c/../d");
  });

  it("query refuses anything but a SELECT HogQL query before calling PostHog", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { columns: ["n"], results: [[1]] } }));
    const map = tools({ fetch });
    for (const hogql of ["DELETE FROM events", "  insert into events values (1)", "", "   ", "selectx 1", "select1", "-- hi\nselect 1", "(select 1)", "drop table events", "UPDATE x SET a = 1", "with a as (select 1) select * from a", "x".repeat(10_001), "SELECT 1; DROP TABLE events"]) {
      await expect(run(map, "posthog_query", { hogql }), hogql.slice(0, 30)).rejects.toMatchObject({ name: "PostHogToolError", code: "invalid_input" });
    }
    await expect(run(map, "posthog_query", { hogql: 5 as unknown as string })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "posthog_query", {})).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
    for (const hogql of ["SELECT 1", "select\n1", " \n\tSeLeCt count() FROM events", `SELECT '${"x".repeat(9_000)}'`]) {
      await expect(run(map, "posthog_query", { hogql })).resolves.toMatchObject({ columns: ["n"] });
    }
    expect(requests).toHaveLength(4);
  });
});

describe("errors", () => {
  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const { fetch } = fakeFetch(() => ({
      status: 400,
      json: { type: "validation_error", code: "invalid_input", detail: `bad query SELECT secret FROM x key=${TOKEN} ${PROJECT_KEY}`, attr: "query" }
    }));
    const map = tools({ fetch });
    const error = await run(map, "posthog_query", { hogql: "SELECT secret FROM x" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(posthog.PostHogToolError);
    expect(error).toMatchObject({ code: "http_error", status: 400, vendorCode: "invalid_input" });
    expect((error as Error).message).toBe("PostHog posthog_query failed: HTTP 400 (invalid_input).");
    const text = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack ?? ""}`;
    for (const leak of [TOKEN, PROJECT_KEY, "SELECT secret", "bad query"]) expect(text).not.toContain(leak);

    const statuses: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of statuses) {
      const answer = fakeFetch(() => ({ status, json: { detail: TOKEN, code: `bad ${TOKEN}` } }));
      const failure = await run(tools({ fetch: answer.fetch }), "posthog_get_insight", { insightId: "5" }).catch((e: unknown) => e) as PostHogModule.PostHogToolError;
      expect(failure, String(status)).toMatchObject({ code, status });
      expect(failure.vendorCode).toBeUndefined();
      expect(failure.message).toBe(`PostHog posthog_get_insight failed: HTTP ${status}.`);
    }
    const dropped: PostHogFetch = async (url) => { throw new Error(`connect ECONNREFUSED ${url} Bearer ${TOKEN}`); };
    const lost = await run(tools({ fetch: dropped }), "posthog_list_feature_flags").catch((e: unknown) => e) as PostHogModule.PostHogToolError;
    expect(lost).toMatchObject({ code: "http_error" });
    expect(lost.message).not.toContain(TOKEN);
    expect(lost.message).not.toContain("ECONNREFUSED");
    const html = fakeFetch(() => ({ text: "<html>gateway</html>" }));
    await expect(run(tools({ fetch: html.fetch }), "posthog_list_feature_flags")).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    await expect(run(map, "posthog_list_feature_flags", {}, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    const controller = new AbortController();
    const hanging: PostHogFetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: hanging }), "posthog_list_feature_flags", {}, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
    vi.useFakeTimers();
    try {
      const deaf: PostHogFetch = () => new Promise(() => {});
      const slow = run(tools({ fetch: deaf, timeoutMs: 50 }), "posthog_list_feature_flags").catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await slow).toMatchObject({ code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("in a run", () => {
  function flagModel() {
    return scriptedModel({ id: "posthog-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "posthog_update_feature_flag", arguments: { flagId: "12", active: false } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and PostHog is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: 12, key: "k", active: false } }));
    const model = flagModel();
    const output = await runAgent({ name: "Growth", model: model.id, tools: posthog.createPostHogTools({ ...BASE, fetch }) }, "Turn off flag 12.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "posthog_update_feature_flag", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);

    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    const denied = await runAgent({ name: "Growth", model: flagModel().id, tools: posthog.createPostHogTools({ ...BASE, fetch }) }, "Turn off flag 12.", {
      providers: [flagModel()], autoTracing: false, approveTool: refused
    });
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "posthog_update_feature_flag", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    const approvedModel = flagModel();
    const approved = await runAgent({ name: "Growth", model: approvedModel.id, tools: posthog.createPostHogTools({ ...BASE, fetch }) }, "Turn off flag 12.", {
      providers: [approvedModel], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { id: 12, active: false } });
    expect(requests).toHaveLength(1);
  });
});
