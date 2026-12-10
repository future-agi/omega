import { Buffer } from "node:buffer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as GreenhouseModule from "./greenhouse.js";
import type { GreenhouseFetch, GreenhouseToolName, GreenhouseToolsOptions } from "./greenhouse.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let greenhouse: typeof GreenhouseModule;
beforeEach(async () => {
  greenhouse ??= await import("./greenhouse.js");
});

const TOKEN = "fixture-greenhouse-token";
const ORIGIN = "https://harvest.greenhouse.io";

interface Recorded {
  readonly method: string;
  readonly rawUrl: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown> | undefined;
  readonly redirect: string;
  readonly signal: AbortSignal;
}
interface Reply { status?: number; json?: unknown; text?: string; headers?: Record<string, string> }

function fakeFetch(reply: (request: Recorded) => Reply = () => ({ json: [] })) {
  const requests: Recorded[] = [];
  const fetch: GreenhouseFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method, rawUrl: url, url: new URL(url), headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body) as Record<string, unknown>,
      redirect: init.redirect, signal: init.signal
    };
    requests.push(request);
    const answer = reply(request);
    const status = answer.status ?? 200;
    const text = answer.text ?? (answer.json === undefined ? "" : JSON.stringify(answer.json));
    const headers = answer.headers ?? {};
    return {
      status, ok: status >= 200 && status < 300, text: async () => text,
      headers: { get: (name: string) => headers[Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase()) ?? ""] ?? null }
    };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<GreenhouseToolsOptions> & { fetch: GreenhouseFetch }): Map<string, ToolDefinition> {
  return new Map(greenhouse.createGreenhouseTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: GreenhouseToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: GreenhouseToolName[] = [
  "greenhouse_list_jobs", "greenhouse_list_job_stages", "greenhouse_list_candidates", "greenhouse_list_applications", "greenhouse_list_scorecards"
];
const WRITE_TOOLS: GreenhouseToolName[] = ["greenhouse_add_note", "greenhouse_move_application"];
const DELETE_TOOLS: GreenhouseToolName[] = ["greenhouse_delete_note"];

const link = (cursor: string, path = "/v3/jobs") => ({ Link: `<${ORIGIN}${path}?cursor=${cursor}>; rel="next"` });

describe("createGreenhouseTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()]).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    expect([...tools({ fetch, allowDelete: false }).keys()]).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    expect([...tools({ fetch, readOnly: true }).keys()]).toEqual(READ_TOOLS);
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()]).toEqual(READ_TOOLS);
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    const { fetch } = fakeFetch();
    expect(() => greenhouse.createGreenhouseTools({ fetch } as GreenhouseToolsOptions)).toThrow(TypeError);
    expect(() => greenhouse.createGreenhouseTools({ fetch, token: TOKEN, getToken: () => TOKEN })).toThrow(TypeError);
    expect(() => greenhouse.createGreenhouseTools({ fetch, getToken: "nope" as never })).toThrow(TypeError);
    for (const bad of ["", "has space", "tab\there", "café", "x".repeat(4097)]) {
      let message = "";
      try { greenhouse.createGreenhouseTools({ fetch, token: bad }); } catch (error) { message = (error as Error).message; }
      expect(message).not.toBe("");
      if (bad.length > 0) expect(message).not.toContain(bad);
    }
    expect(() => greenhouse.createGreenhouseTools({ fetch, token: "x".repeat(4096) })).not.toThrow();
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    const { fetch } = fakeFetch();
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const bad of ["false", 0, 1, null, "true"]) expect(() => greenhouse.createGreenhouseTools({ fetch, token: TOKEN, [key]: bad as never })).toThrow(TypeError);
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity, 2147483648, "5", null]) expect(() => greenhouse.createGreenhouseTools({ fetch, token: TOKEN, timeoutMs: bad as never })).toThrow(TypeError);
    for (const bad of [0, 101, 1.5, "5"]) expect(() => greenhouse.createGreenhouseTools({ fetch, token: TOKEN, maxResults: bad as never })).toThrow(TypeError);
    expect(() => greenhouse.createGreenhouseTools({ fetch, token: TOKEN, timeoutMs: 2147483647 })).not.toThrow();
    expect(greenhouse.GREENHOUSE_MAX_RESULTS).toBe(100);
    expect(greenhouse.GREENHOUSE_DEFAULT_TIMEOUT_MS).toBe(30_000);
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(map.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations as { destructive?: boolean; openWorld?: boolean; risk?: string; approval?: { mode?: string } };
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(["high", "critical"]).toContain(annotations.risk);
      expect(annotations.approval?.mode).not.toBe("never");
    }
    expect(map.get("greenhouse_add_note")!.annotations).toMatchObject({ risk: "high" });
    expect(map.get("greenhouse_move_application")!.annotations).toMatchObject({ risk: "critical" });
    expect(map.get("greenhouse_delete_note")!.annotations).toMatchObject({ risk: "critical" });
  });

  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    const map = tools({ fetch });
    await run(map, "greenhouse_list_jobs", { status: "open" });
    await run(map, "greenhouse_list_candidates", { email: "ada@example.com" });
    for (const request of requests) {
      expect(request.url.origin).toBe(ORIGIN);
      expect(request.url.pathname.startsWith("/v3/")).toBe(true);
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.rawUrl).not.toContain(TOKEN);
      expect(request.redirect).toBe("manual");
      expect(request.method).toBe("GET");
    }
    const local = fakeFetch(() => ({ json: [] }));
    await run(tools({ fetch: local.fetch, baseUrl: "http://127.0.0.1:8080" }), "greenhouse_list_jobs");
    expect(local.requests[0]!.rawUrl.startsWith("http://127.0.0.1:8080/v3/jobs")).toBe(true);
    for (const bad of ["http://example.com", "https://harvest.greenhouse.io/v1", "https://harvest.greenhouse.io?x=1", "https://user:pw@harvest.greenhouse.io", "ftp://x"]) {
      expect(() => greenhouse.createGreenhouseTools({ fetch, token: TOKEN, baseUrl: bad })).toThrow(TypeError);
    }
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const job = (id: number) => ({ id, name: `Job ${id}`, status: "open" });
    // The vendor returns short pages: two records each.
    const { fetch, requests } = fakeFetch((request) => {
      const cursor = request.url.searchParams.get("cursor");
      if (cursor === null) return { json: [job(1), job(2)], headers: link("c2") };
      if (cursor === "c2") return { json: [job(3), job(4)], headers: link("c3") };
      return { json: [job(5), job(6)], headers: link("c4") };
    });
    const map = tools({ fetch, maxPages: 2 });
    const two = await run(map, "greenhouse_list_jobs", { limit: 4 }) as { jobs: { id: number }[]; truncated: boolean; nextCursor?: string };
    expect(two.jobs.map((j) => j.id)).toEqual([1, 2, 3, 4]);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.url.searchParams.get("per_page")).toBe("4");
    expect(two.nextCursor).toBe("c3");
    expect(two.truncated).toBe(true);

    const capped = await run(tools({ fetch: fakeFetch(() => ({ json: [job(1), job(2)] })).fetch }), "greenhouse_list_jobs", { limit: 2 }) as { jobs: unknown[]; truncated: boolean; nextCursor?: string };
    expect(capped.jobs).toHaveLength(2);
    expect(capped.truncated).toBe(false);
    expect("nextCursor" in capped).toBe(false);

    const limited = await run(tools({ fetch: fakeFetch(() => ({ json: [job(1), job(2), job(3)] })).fetch, maxResults: 2 }), "greenhouse_list_jobs", { limit: 50 }) as { jobs: unknown[]; truncated: boolean };
    expect(limited.jobs).toHaveLength(2);
    expect(limited.truncated).toBe(true);
  });

  it("refuses a next page link on another origin", async () => {
    for (const next of [
      "https://evil.example/v3/jobs?cursor=abc",
      "http://harvest.greenhouse.io/v3/jobs?cursor=abc",
      "https://harvest.greenhouse.io.evil.example/v3/jobs?cursor=abc",
      "https://user@harvest.greenhouse.io/v3/jobs?cursor=abc"
    ]) {
      const { fetch, requests } = fakeFetch(() => ({ json: [{ id: 1, name: "A" }], headers: { Link: `<${next}>; rel="next"` } }));
      const result = await run(tools({ fetch }), "greenhouse_list_jobs", { limit: 5 }) as { jobs: unknown[]; nextCursor?: string };
      expect(result.jobs).toHaveLength(1);
      expect("nextCursor" in result).toBe(false);
      expect(requests).toHaveLength(1);
    }
  });

  it("read tools project compact JSON", async () => {
    const long = "x".repeat(400);
    const { fetch } = fakeFetch((request) => {
      const path = request.url.pathname;
      if (path === "/v3/jobs") return { json: [{ id: 11, name: long, status: "open", requisition_id: "R-1", department_id: 4, office_ids: [1, 2], opened_at: "2026-01-01T00:00:00Z", closed_at: null, updated_at: "2026-02-01T00:00:00Z", notes: "private", custom_fields: { a: 1 } }] };
      if (path === "/v3/job_interview_stages") return { json: [{ id: 21, job_id: 11, name: "Phone screen", sort_order: 1, active: true, interviews: [{ x: 1 }] }] };
      if (path === "/v3/candidates") return { json: [{ id: 31, first_name: "Ada", last_name: "Lovelace", preferred_name: null, company: "Engine", title: "Analyst", tags: ["a", "b"], email_addresses: [{ value: "ada@example.com", type: "personal", extra: 1 }], phone_numbers: [{ value: "555" }], addresses: [{ value: "1 Way" }], social_media_addresses: [{ value: "x" }], custom_fields: { a: 1 }, linked_user_ids: [1], private: false, last_activity_at: "2026-02-02T00:00:00Z", updated_at: "2026-02-03T00:00:00Z" }] };
      if (path === "/v3/applications") return { json: [{ id: 41, candidate_id: 31, job_id: 11, status: "in_process", stage_id: 51, job_interview_stage_id: 21, stage_name: "Phone screen", prospect: false, rejection_reason_id: null, rejected_at: null, last_activity_at: "2026-02-04T00:00:00Z", created_at: "2026-01-02T00:00:00Z", answers: [{ q: "a" }], custom_fields: {}, location_address: "x" }] };
      return { json: [{ id: 61, application_id: 41, interview_kit_id: 7, interviewer_id: 8, submitter_id: 9, status: "complete", candidate_rating: "yes", interviewed_at: "2026-02-05T00:00:00Z", submitted_at: "2026-02-06T00:00:00Z", notes: "n".repeat(2500), public_notes: "ok", private_notes: "secret", notes_with_tags: "x" }] };
    });
    const map = tools({ fetch });
    const jobs = await run(map, "greenhouse_list_jobs") as { jobs: Record<string, unknown>[] };
    expect(Object.keys(jobs.jobs[0]!).sort()).toEqual(["closed_at", "department_id", "id", "name", "office_ids", "opened_at", "requisition_id", "status", "updated_at"]);
    expect((jobs.jobs[0]!.name as string).length).toBe(300);
    const stages = await run(map, "greenhouse_list_job_stages", { jobId: 11 }) as { stages: Record<string, unknown>[] };
    expect(Object.keys(stages.stages[0]!).sort()).toEqual(["active", "id", "job_id", "name", "sort_order"]);
    const candidates = await run(map, "greenhouse_list_candidates") as { candidates: Record<string, unknown>[] };
    expect(Object.keys(candidates.candidates[0]!).sort()).toEqual(["company", "email_addresses", "first_name", "id", "last_activity_at", "last_name", "preferred_name", "private", "tags", "title", "updated_at"]);
    expect(candidates.candidates[0]!.email_addresses).toEqual([{ value: "ada@example.com", type: "personal" }]);
    const applications = await run(map, "greenhouse_list_applications") as { applications: Record<string, unknown>[] };
    expect(Object.keys(applications.applications[0]!).sort()).toEqual(["candidate_id", "created_at", "id", "job_id", "job_interview_stage_id", "last_activity_at", "prospect", "rejected_at", "rejection_reason_id", "stage_id", "stage_name", "status"]);
    const scorecards = await run(map, "greenhouse_list_scorecards", { applicationId: 41 }) as { scorecards: Record<string, unknown>[] };
    const card = scorecards.scorecards[0]!;
    expect(Object.keys(card)).not.toContain("private_notes");
    expect(Object.keys(card)).not.toContain("notes_with_tags");
    expect((card.notes as string).length).toBe(2000);
    expect(card.truncated).toBe(true);
    expect(JSON.stringify([jobs, stages, candidates, applications, scorecards])).not.toContain("secret");
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.url.pathname === "/v3/notes" && request.method === "POST") return { status: 201, json: { id: 71, candidate_id: 31, application_id: 41, visibility: "admin_only_visible", created_at: "2026-03-01T00:00:00Z", body: "echo", user: { id: 1 } } };
      if (request.url.pathname.endsWith("/move")) return { status: 204, text: "" };
      return { status: 200, json: { message: "Note deleted" } };
    });
    const map = tools({ fetch });
    const note = await run(map, "greenhouse_add_note", { candidateId: 31, body: "Good call.\nNext steps.", applicationId: "41" });
    expect(note).toEqual({ id: 71, candidate_id: 31, application_id: 41, visibility: "admin_only_visible", created_at: "2026-03-01T00:00:00Z" });
    expect(requests[0]).toMatchObject({ method: "POST", body: { candidate_id: 31, body: "Good call.\nNext steps.", note_type: "NOTE", visibility: "admin_only", application_id: 41 } });
    expect(requests[0]!.url.pathname).toBe("/v3/notes");
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(Object.keys(requests[0]!.body!).sort()).toEqual(["application_id", "body", "candidate_id", "note_type", "visibility"]);
    await run(map, "greenhouse_add_note", { candidateId: 31, body: "x", visibility: "public" });
    expect(requests[1]!.body).toEqual({ candidate_id: 31, body: "x", note_type: "NOTE", visibility: "public" });
    const moved = await run(map, "greenhouse_move_application", { applicationId: 41, fromStageId: 21, toStageId: "22" });
    expect(moved).toEqual({ moved: true, applicationId: 41, toStageId: 22 });
    expect(requests[2]).toMatchObject({ method: "POST", body: { from_stage_id: 21, to_stage_id: 22 } });
    expect(requests[2]!.url.pathname).toBe("/v3/applications/41/move");
    const deleted = await run(map, "greenhouse_delete_note", { noteId: 71 });
    expect(deleted).toEqual({ deleted: true, noteId: 71 });
    expect(requests[3]).toMatchObject({ method: "DELETE" });
    expect(requests[3]!.url.pathname).toBe("/v3/notes/71");
    expect(requests[3]!.body).toBeUndefined();
  });

  it("refuses an id or name that could change the request path, without calling Greenhouse", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const badIds = ["../1", "1/2", "1?x=1", "01", "0", 0, -1, 1.5, "9007199254740992", 9007199254740992, "12345678901234567", "", " 1", "1 ", "1e3", null, [], {}, true];
    for (const bad of badIds) {
      await expect(run(map, "greenhouse_move_application", { applicationId: bad as never, fromStageId: 1, toStageId: 2 })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "greenhouse_delete_note", { noteId: bad as never })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "greenhouse_list_applications", { candidateId: bad as never })).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const bad of ["a,b", "a|b", "a&b", "a;b", "a#b", "a?b", "a/b", "a\\b", "a\"b", "a'b", "a b@c.d", "a\u0000@b.c", "a@b@c", "noat", `${"x".repeat(251)}@b.c`]) {
      await expect(run(map, "greenhouse_list_candidates", { email: bad })).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const bad of ["a,b", "a&b", " lead", "trail ", "two  spaces", "a\nb", "a?b", "x".repeat(256)]) {
      await expect(run(map, "greenhouse_list_candidates", { tag: bad })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "greenhouse_add_note", { candidateId: 1, body: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "greenhouse_add_note", { candidateId: 1, body: "a\u0007b" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "greenhouse_add_note", { candidateId: 1, body: "x".repeat(10_001) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "greenhouse_add_note", { candidateId: 1, body: "x", visibility: "everyone" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "greenhouse_list_jobs", { status: "bogus" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "greenhouse_list_jobs", { limit: 0 })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
    // A tag with single inner spaces is fine and is URL-encoded.
    await run(map, "greenhouse_list_candidates", { tag: "senior engineer" });
    expect(requests[0]!.rawUrl).toContain("tag=senior%20engineer");
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const body = { message: "Candidate ada@example.com not found", errors: [{ message: "bad", field: "email" }] };
    for (const [status, code] of [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [422, "http_error"], [500, "http_error"]] as const) {
      const { fetch } = fakeFetch(() => ({ status, json: body }));
      const error = await run(tools({ fetch }), "greenhouse_list_candidates", { email: "ada@example.com" }).catch((e: unknown) => e) as InstanceType<typeof greenhouse.GreenhouseToolError>;
      expect(error).toBeInstanceOf(greenhouse.GreenhouseToolError);
      expect(error.code).toBe(code);
      expect(error.status).toBe(status);
      expect(error.message).toContain(`HTTP ${status}`);
      for (const secret of ["not found", "ada@example.com", TOKEN, "bad"]) expect(error.message).not.toContain(secret);
    }
    const limited = fakeFetch(() => ({ status: 429, json: body, headers: { "Retry-After": "12", "X-RateLimit-Remaining": "0" } }));
    const rate = await run(tools({ fetch: limited.fetch }), "greenhouse_list_jobs").catch((e: unknown) => e) as InstanceType<typeof greenhouse.GreenhouseToolError>;
    expect(rate).toMatchObject({ code: "rate_limited", status: 429, retryAfterSec: 12 });
    expect(rate.message).toContain("12");
    expect(limited.requests).toHaveLength(1);
    for (const bad of ["-1", "3601", "1.5", "soon", "1e2", ""]) {
      const odd = fakeFetch(() => ({ status: 429, headers: { "Retry-After": bad } }));
      const error = await run(tools({ fetch: odd.fetch }), "greenhouse_list_jobs").catch((e: unknown) => e) as InstanceType<typeof greenhouse.GreenhouseToolError>;
      expect(error.retryAfterSec).toBeUndefined();
    }
    const html = fakeFetch(() => ({ text: "<html>nope</html>" }));
    await expect(run(tools({ fetch: html.fetch }), "greenhouse_list_jobs")).rejects.toMatchObject({ code: "invalid_response" });
    const object = fakeFetch(() => ({ json: { jobs: [] } }));
    await expect(run(tools({ fetch: object.fetch }), "greenhouse_list_jobs")).rejects.toMatchObject({ code: "invalid_response" });
    const redirect = fakeFetch(() => ({ status: 302, headers: { Location: "https://evil.example" } }));
    await expect(run(tools({ fetch: redirect.fetch }), "greenhouse_list_jobs")).rejects.toMatchObject({ code: "http_error", status: 302 });
  });

  it("asks the credential getter on every call", async () => {
    let n = 0;
    const { fetch, requests } = fakeFetch();
    const map = new Map(greenhouse.createGreenhouseTools({ fetch, getToken: () => `fixture-token-${++n}` }).map((tool) => [tool.name, tool]));
    await run(map, "greenhouse_list_jobs");
    await run(map, "greenhouse_list_jobs");
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);
    const failing = new Map(greenhouse.createGreenhouseTools({ fetch, getToken: () => { throw new Error(`leak ${TOKEN}`); } }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "greenhouse_list_jobs").catch((e: unknown) => e) as Error & { code: string };
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("leak");
    const rejecting = new Map(greenhouse.createGreenhouseTools({ fetch, getToken: async () => { throw new Error("secret-reason"); } }).map((tool) => [tool.name, tool]));
    await expect(run(rejecting, "greenhouse_list_jobs")).rejects.toMatchObject({ code: "credential_unavailable" });
    const unusable = new Map(greenhouse.createGreenhouseTools({ fetch, getToken: () => "has space" }).map((tool) => [tool.name, tool]));
    await expect(run(unusable, "greenhouse_list_jobs")).rejects.toMatchObject({ code: "credential_unavailable" });
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch();
    expect(() => greenhouse.createGreenhouseTools(Object.create({ token: TOKEN, fetch }) as GreenhouseToolsOptions)).toThrow(TypeError);
    const inheritedFlags = greenhouse.createGreenhouseTools(Object.assign(Object.create({ readOnly: true, allowDelete: false }) as object, { token: TOKEN, fetch }) as GreenhouseToolsOptions);
    expect(inheritedFlags.map((t) => t.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    const map = new Map(inheritedFlags.map((tool) => [tool.name, tool]));
    await run(map, "greenhouse_list_jobs", Object.create({ status: "bogus", limit: 0 }) as JsonObject);
    expect(requests[0]!.url.searchParams.get("status")).toBeNull();
    await expect(run(map, "greenhouse_delete_note", Object.create({ noteId: 1 }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(1);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const controller = new AbortController();
    controller.abort();
    await expect(run(tools({ fetch }), "greenhouse_list_jobs", {}, { signal: controller.signal } as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    // An abort while the request hangs rejects too, even if fetch ignores the signal.
    const live = new AbortController();
    const hanging: GreenhouseFetch = () => new Promise(() => undefined);
    const pending = run(tools({ fetch: hanging }), "greenhouse_list_jobs", {}, { signal: live.signal } as ToolExecutionContext);
    live.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    await expect(run(tools({ fetch: hanging, timeoutMs: 20 }), "greenhouse_list_jobs")).rejects.toMatchObject({ code: "timeout" });
  });

  it("greenhouse_list_applications with a cursor sends cursor as the only query parameter and refuses jobId or limit alongside it", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    const map = tools({ fetch });
    await run(map, "greenhouse_list_applications", { cursor: "abc-DEF_12=" });
    expect(requests[0]!.rawUrl).toBe(`${ORIGIN}/v3/applications?cursor=abc-DEF_12=`);
    expect([...requests[0]!.url.searchParams.keys()]).toEqual(["cursor"]);
    for (const extra of [{ jobId: 1 }, { limit: 5 }, { status: "hired" }, { candidateId: 2 }]) {
      await expect(run(map, "greenhouse_list_applications", { cursor: "abc", ...extra })).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const bad of ["a b", "a&b=1", "a#", "a?", "", "x".repeat(4097), "é"]) {
      await expect(run(map, "greenhouse_list_applications", { cursor: bad })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await run(map, "greenhouse_list_applications", { jobId: 7, candidateId: "8", status: "in_process", limit: 10 });
    const first = requests.at(-1)!.url;
    expect(first.searchParams.get("job_ids")).toBe("7");
    expect(first.searchParams.get("candidate_ids")).toBe("8");
    expect(first.searchParams.get("status")).toBe("in_process");
    expect(first.searchParams.get("per_page")).toBe("10");
    expect(first.searchParams.has("job_id")).toBe(false);
    expect(requests).toHaveLength(2);
  });

  it("a next link on another origin or path, or with a query parameter other than cursor, ends paging without a nextCursor", async () => {
    for (const next of [
      `${ORIGIN}/v3/candidates?cursor=abc`,
      `${ORIGIN}/v3/jobs?cursor=abc&per_page=500`,
      `${ORIGIN}/v3/jobs?page=2`,
      `${ORIGIN}/v3/jobs?cursor=abc#frag`,
      `${ORIGIN}/v3/jobs/../jobs?cursor=abc`,
      `${ORIGIN}/v3/jobs?cursor=a b`,
      `${ORIGIN}/v3/jobs`,
      `${ORIGIN}/v3/jobs?cursor=`,
      "/v3/jobs?cursor=abc"
    ]) {
      const { fetch, requests } = fakeFetch(() => ({ json: [{ id: 1, name: "A" }], headers: { Link: `<${next}>; rel="next"` } }));
      const result = await run(tools({ fetch }), "greenhouse_list_jobs", { limit: 5 }) as { jobs: unknown[]; nextCursor?: string };
      expect(result.jobs).toHaveLength(1);
      expect("nextCursor" in result).toBe(false);
      expect(requests).toHaveLength(1);
    }
    // Only rel="next" counts; prev and last links are ignored, and a next link may sit among them.
    const mixed = fakeFetch(() => ({ json: [{ id: 1, name: "A" }], headers: { Link: `<${ORIGIN}/v3/jobs?cursor=p1>; rel="prev", <${ORIGIN}/v3/jobs?cursor=n1>; rel="next", <${ORIGIN}/v3/jobs?cursor=l1>; rel="last"` } }));
    const result = await run(tools({ fetch: mixed.fetch }), "greenhouse_list_jobs", { limit: 1 }) as { nextCursor?: string };
    expect(result.nextCursor).toBe("n1");
  });

  it("greenhouse_move_application refuses a missing toStageId and never sends to_job_id or email_from_user_id", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204, text: "" }));
    const map = tools({ fetch });
    await expect(run(map, "greenhouse_move_application", { applicationId: 1, fromStageId: 2 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "greenhouse_move_application", { applicationId: 1, toStageId: 2 })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
    await run(map, "greenhouse_move_application", { applicationId: 1, fromStageId: 2, toStageId: 3, to_job_id: 9, toJobId: 9, email_from_user_id: 4, emailFromUserId: 4 } as JsonObject);
    expect(Object.keys(requests[0]!.body!).sort()).toEqual(["from_stage_id", "to_stage_id"]);
    const description = map.get("greenhouse_move_application")!.description;
    expect(description).not.toMatch(/verified|confirmed/i);
  });

  it("a cursor taken from a next link is sent byte-for-byte, never percent-encoded a second time", async () => {
    const cursor = "ab%3D%3Dc-d_e=";
    const { fetch, requests } = fakeFetch((request) => request.url.search === "" || request.url.search.startsWith("?per_page")
      ? { json: [{ id: 1, name: "A" }], headers: link(cursor) }
      : { json: [] });
    const map = tools({ fetch });
    const page = await run(map, "greenhouse_list_jobs", { limit: 1 }) as { nextCursor: string };
    expect(page.nextCursor).toBe(cursor);
    await run(map, "greenhouse_list_jobs", { cursor: page.nextCursor });
    expect(requests[1]!.rawUrl).toBe(`${ORIGIN}/v3/jobs?cursor=${cursor}`);
    expect(requests[1]!.rawUrl).not.toContain("%25");
  });

  it("greenhouse_list_scorecards and greenhouse_list_job_stages refuse a call with neither their id nor a cursor", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    await expect(run(map, "greenhouse_list_scorecards", {})).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "greenhouse_list_job_stages", {})).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "greenhouse_list_scorecards", { applicationId: 1, cursor: "abc" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "greenhouse_list_job_stages", { jobId: 1, cursor: "abc" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
    await run(map, "greenhouse_list_scorecards", { applicationId: 5, status: "complete" });
    expect(requests[0]!.url.pathname).toBe("/v3/scorecards");
    expect(requests[0]!.url.searchParams.get("application_ids")).toBe("5");
    expect(requests[0]!.url.searchParams.get("status")).toBe("complete");
    await run(map, "greenhouse_list_job_stages", { jobId: 6, active: true });
    expect(requests[1]!.url.pathname).toBe("/v3/job_interview_stages");
    expect(requests[1]!.url.searchParams.get("job_ids")).toBe("6");
    expect(requests[1]!.url.searchParams.get("active")).toBe("true");
    await run(map, "greenhouse_list_scorecards", { cursor: "abc" });
    await run(map, "greenhouse_list_job_stages", { cursor: "abc" });
    expect(requests).toHaveLength(4);
  });

  it("a list response with an empty array returns an empty page, and a 403 surfaces as status only", async () => {
    const { fetch } = fakeFetch(() => ({ json: [] }));
    const map = tools({ fetch });
    expect(await run(map, "greenhouse_list_candidates")).toEqual({ candidates: [], truncated: false });
    const denied = fakeFetch(() => ({ status: 403, json: { message: "You do not have permission", errors: [] } }));
    const error = await run(tools({ fetch: denied.fetch }), "greenhouse_list_candidates").catch((e: unknown) => e) as Error & { code: string; status: number };
    expect(error).toMatchObject({ code: "forbidden", status: 403 });
    expect(error.message).not.toContain("permission");
  });

  it("a result over the size cap drops whole later pages and points nextCursor at the first page dropped", async () => {
    // Each scorecard is about 4.2 KB of JSON, so one page of 10 fits the 65,536-byte cap and two pages do not.
    const card = (id: number) => ({ id, application_id: 41, status: "complete", notes: "n".repeat(2000), public_notes: "p".repeat(2000) });
    const page = (from: number) => Array.from({ length: 10 }, (_, i) => card(from + i));
    const { fetch } = fakeFetch((request) => {
      const cursor = request.url.searchParams.get("cursor");
      if (cursor === null) return { json: page(1), headers: link("c2", "/v3/scorecards") };
      if (cursor === "c2") return { json: page(11), headers: link("c3", "/v3/scorecards") };
      return { json: page(21), headers: link("c4", "/v3/scorecards") };
    });
    const result = await run(tools({ fetch }), "greenhouse_list_scorecards", { applicationId: 41 }) as { scorecards: { id: number }[]; truncated: boolean; nextCursor?: string; suggestedLimit?: number };
    expect(result.scorecards.map((c) => c.id)).toEqual(page(1).map((c) => c.id));
    expect(result.nextCursor).toBe("c2");
    expect(result.truncated).toBe(true);
    expect("suggestedLimit" in result).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(65_536);
  });

  it("a single page over the size cap keeps what fits and returns suggestedLimit for a new call without cursor", async () => {
    const card = (id: number) => ({ id, application_id: 41, status: "complete", notes: "n".repeat(2000), public_notes: "p".repeat(2000) });
    const { fetch } = fakeFetch(() => ({ json: Array.from({ length: 25 }, (_, i) => card(i + 1)) }));
    const result = await run(tools({ fetch }), "greenhouse_list_scorecards", { cursor: "abc" }) as { scorecards: { id: number }[]; truncated: boolean; nextCursor?: string; suggestedLimit?: number };
    expect(result.scorecards.length).toBeGreaterThan(0);
    expect(result.scorecards.length).toBeLessThan(25);
    expect(result.suggestedLimit).toBe(result.scorecards.length);
    expect(result.truncated).toBe(true);
    expect("nextCursor" in result).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(65_536);
    expect(tools({ fetch }).get("greenhouse_list_scorecards")!.description).toContain("suggestedLimit");
  });

  it("greenhouse_add_note refuses C1 control characters and line or paragraph separators in the body", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const body of ["a\u0080b", "a\u0085b", "a\u009fb", "a b", "a b"]) {
      await expect(run(map, "greenhouse_add_note", { candidateId: 1, body })).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
  });
});

describe("in a run", () => {
  function noteModel() {
    return scriptedModel({ id: "greenhouse-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "greenhouse_move_application", arguments: { applicationId: 41, fromStageId: 21, toStageId: 22 } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Greenhouse is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204, text: "" }));
    const model = noteModel();
    const output = await runAgent({ name: "Recruiting", model: model.id, tools: greenhouse.createGreenhouseTools({ token: TOKEN, fetch }) }, "Advance application 41.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "greenhouse_move_application", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool with the move's critical risk, and calls Greenhouse only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204, text: "" }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    const denied = await runAgent({ name: "Recruiting", model: noteModel().id, tools: greenhouse.createGreenhouseTools({ token: TOKEN, fetch }) }, "Advance application 41.", {
      providers: [noteModel()], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "greenhouse_move_application", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);
    const approved = await runAgent({ name: "Recruiting", model: noteModel().id, tools: greenhouse.createGreenhouseTools({ token: TOKEN, fetch }) }, "Advance application 41.", {
      providers: [noteModel()], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { moved: true, applicationId: 41, toStageId: 22 } });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });
});
