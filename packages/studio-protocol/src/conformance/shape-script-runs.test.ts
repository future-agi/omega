// The shape suite's orchestration-script runs pass, driven against a small in-memory server that follows the protocol:
// every response it provokes conforms to the document, it produces every declared status of the five operations except
// the ones it reports it cannot (the 64-event cap; 401 and 403 come from the suite's token and origin loop).
import { describe, expect, it } from "vitest";
import { isStudioScriptRunId, parseStudioScriptRunEvent, parseStudioScriptRunListQuery, parseStudioScriptRunRecord, STUDIO_SCRIPT_RUN_LIMITS } from "../script-run.js";
import { STUDIO_OPERATIONS, studioOpenApiDocument } from "./openapi.js";
import { exerciseScriptRuns } from "./shape-script-runs.js";
import { checkResponse } from "./shape-suite.js";
import type { StudioShapeCall } from "./shape-runs.js";
import type { StudioJsonSchema } from "./json-schema.js";

const MAX_BODY = 4096;
const OPERATION_IDS = ["recordScriptRun", "appendScriptRunEvent", "listScriptRuns", "getScriptRun", "listScriptRunEvents"];

function fakeServer() {
  const runs = new Map<string, Record<string, unknown>>();
  const events = new Map<string, Array<Record<string, unknown>>>();
  let seq = 0;
  const refuse = (status: number, code: string, field?: string) => ({ status, body: { error: { code, message: code, ...(field === undefined ? {} : { details: { field } }) } } });
  return (method: string, url: string, text: string | undefined): { status: number; body: unknown } => {
    const { pathname, searchParams } = new URL(url, "http://studio.invalid");
    if (pathname === "/studio/v1/info") return { status: 200, body: { limits: { maxBodyBytes: MAX_BODY } } };
    if (text !== undefined && text.length > MAX_BODY) return refuse(413, "body_too_large");
    const [, id, tail] = /^\/studio\/v1\/script-runs(?:\/([^/]+)(\/events)?)?$/.exec(pathname) ?? [];
    let body: unknown;
    if (text !== undefined) {
      try { body = JSON.parse(text); } catch { return refuse(400, "invalid_request", "$"); }
    }
    if (id === undefined) {
      const query = parseStudioScriptRunListQuery(searchParams);
      if (!query.ok) return refuse(400, "invalid_request", query.field);
      const matching = [...runs.values()].filter((run) => query.value.sessionId === undefined || run.sessionId === query.value.sessionId)
        .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
      const page = matching.slice(query.value.offset, query.value.offset + query.value.limit);
      const next = query.value.offset + page.length;
      return { status: 200, body: { runs: page, total: matching.length, nextOffset: next < matching.length ? next : null } };
    }
    if (!isStudioScriptRunId(id)) return refuse(400, "invalid_request", "runId");
    const stored = runs.get(id);
    if (method === "PUT" && tail === undefined) {
      const parsed = parseStudioScriptRunRecord(body);
      if (!parsed.ok) return refuse(400, "invalid_request", parsed.field);
      if (stored !== undefined && stored.status !== "running" && parsed.value.status === "running") return refuse(409, "conflict");
      const now = new Date().toISOString();
      const run = {
        runId: id, kind: parsed.value.kind, threadId: parsed.value.threadId ?? null, sessionId: parsed.value.sessionId ?? null, status: parsed.value.status,
        startedAt: stored?.startedAt ?? parsed.value.startedAt, endedAt: parsed.value.endedAt ?? null, title: parsed.value.title,
        createdAt: stored?.createdAt ?? now, updatedAt: now
      };
      runs.set(id, run);
      return { status: 200, body: run };
    }
    if (stored === undefined) return refuse(404, "not_found");
    const list = events.get(id) ?? [];
    if (method === "POST") {
      const parsed = parseStudioScriptRunEvent(body);
      if (!parsed.ok) return refuse(400, "invalid_request", parsed.field);
      if (list.length >= STUDIO_SCRIPT_RUN_LIMITS.events) return refuse(409, "conflict");
      const view = { ...parsed.value, seq: ++seq, recordedAt: new Date().toISOString() };
      events.set(id, [...list, view]);
      return { status: 201, body: view };
    }
    return { status: 200, body: tail === undefined ? { ...stored, events: list } : { events: list } };
  };
}

describe("the shape suite's orchestration-script runs pass", () => {
  it("conforms, and covers every declared status but the event cap and the token and origin refusals", async () => {
    const server = fakeServer();
    const document = studioOpenApiDocument() as StudioJsonSchema;
    const checks: Array<{ operationId: string | null; status: number; ok: boolean; violations: unknown[] }> = [];
    const call: StudioShapeCall = async (method, path, init = {}) => {
      const text = init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body);
      const answer = server(method, path, text);
      const body = JSON.stringify(answer.body);
      if (!path.startsWith("/studio/v1/info")) checks.push({ ...checkResponse(document, method.toLowerCase() as "get", path, answer.status, "application/json", body), status: answer.status });
      return { status: answer.status, body: answer.body, text: body, headers: new Headers({ "content-type": "application/json" }) };
    };
    const skipped = await exerciseScriptRuns(call);
    expect(checks.filter((check) => !check.ok)).toEqual([]);
    const seen = new Set(checks.map((check) => `${check.operationId} ${check.status}`));
    const due = STUDIO_OPERATIONS.filter((operation) => OPERATION_IDS.includes(operation.operationId))
      .flatMap((operation) => Object.keys(operation.responses).filter((status) => status !== "401" && status !== "403").map((status) => `${operation.operationId} ${status}`));
    expect(due.filter((pair) => !seen.has(pair) && !skipped.includes(pair))).toEqual([]);
    expect(skipped).toEqual(["appendScriptRunEvent 409"]);
  });
});
