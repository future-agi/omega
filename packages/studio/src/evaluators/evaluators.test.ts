import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseStudioEvaluatorList, parseStudioEvaluatorVersion, STUDIO_RECEIPT_HEADER, studioEvaluatorJudgeKey, withStudioToken } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { STUDIO_ROUTES } from "../routes/index.js";
import { withStudioWriteReceipts } from "../receipts/write-receipts.js";

const TOKEN = "studio_evaluators_unit_fixture_000000000000";
const ROOT = "/studio/v1/evaluators";
const judge = { kind: "output.contains", params: { text: "hello" } } as const;
const request = { name: "answer-check", judge };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve(maxBodyBytes = 1_048_576) {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-evaluators-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const open = async () => {
    const store = await StudioDevStore.open({ location });
    const server = await startStudioServer({ token: TOKEN, devStore: store, maxRequestBodyBytes: maxBodyBytes,
      project: { name: "evaluators-test", root: dir, source: "manifest", secretValues: [], entries: [] } });
    let closed = false;
    const close = async () => { if (!closed) { closed = true; await server.close(); await store.close(); } };
    cleanups.push(close);
    const call = (method: string, route = ROOT, body?: unknown) => fetch(server.url + route, withStudioToken(TOKEN, {
      method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    }));
    return { call, close, store, url: server.url };
  };
  return { ...await open(), reopen: open };
}

async function refusal(response: Response, status: number, code: string, at?: string) {
  expect(response.status).toBe(status);
  const body = await response.json();
  expect(body).toEqual({ error: { code, message: expect.any(String) } });
  if (at !== undefined) expect(body.error.message).toContain(at);
  return body;
}

async function create(call: Awaited<ReturnType<typeof serve>>["call"], body: unknown = request, status = 201) {
  const response = await call("POST", ROOT, body);
  expect(response.status).toBe(status);
  return parseStudioEvaluatorVersion(await response.json());
}

describe("versioned evaluator registry over Studio HTTP", () => {
  it("creates v1, returns the identical version on re-push, and versions judge or description changes", async () => {
    const { call } = await serve();
    const first = await create(call);
    expect(first).toEqual({ ...request, version: 1, createdAt: expect.any(String) });
    expect(await create(call, { name: request.name, judge: { params: { text: "hello" }, kind: "output.contains" } }, 200)).toEqual(first);
    const second = await create(call, { ...request, judge: { ...judge, params: { text: "goodbye" } } });
    expect(second.version).toBe(2);
    const third = await create(call, { ...request, judge: second.judge, description: "Checks the answer" });
    expect(third.version).toBe(3);
    expect(await create(call, { ...request, judge: third.judge, description: third.description }, 200)).toEqual(third);
    expect(await create(call, { ...request, judge: third.judge })).toMatchObject({ version: 4 });
    expect(await create(call, { ...request, judge: third.judge, description: "" })).toMatchObject({ version: 5, description: "" });
  });

  it("lists one latest version per name in name order with name totals and limit/offset pages", async () => {
    const { call } = await serve();
    await create(call, { ...request, name: "zebra" });
    await create(call, { ...request, name: "alpha" });
    const latest = await create(call, { ...request, name: "alpha", description: "latest" });
    const all = parseStudioEvaluatorList(await (await call("GET")).json());
    expect(all.total).toBe(2);
    expect(all.evaluators.map(({ name, version }) => ({ name, version }))).toEqual([{ name: "alpha", version: 2 }, { name: "zebra", version: 1 }]);
    expect(parseStudioEvaluatorList(await (await call("GET", `${ROOT}?limit=1&offset=0`)).json())).toEqual({ evaluators: [latest], total: 2 });
    const page = parseStudioEvaluatorList(await (await call("GET", `${ROOT}?limit=1&offset=1`)).json());
    expect(page.total).toBe(2);
    expect(page.evaluators.map((row) => row.name)).toEqual(["zebra"]);
    for (const query of ["limit=0", "offset=20"]) {
      expect(parseStudioEvaluatorList(await (await call("GET", `${ROOT}?${query}`)).json())).toEqual({ evaluators: [], total: 2 });
    }
  });

  it("reads latest and both pinned versions, distinguishing an unknown name from an unknown version", async () => {
    const { call } = await serve();
    const first = await create(call);
    const second = await create(call, { ...request, description: "second" });
    const route = `${ROOT}/${request.name}`;
    for (const [suffix, expected] of [["", second], ["/versions/1", first], ["/versions/2", second]] as const) {
      const response = await call("GET", route + suffix);
      expect(response.status).toBe(200);
      expect(parseStudioEvaluatorVersion(await response.json())).toEqual(expected);
    }
    await refusal(await call("GET", `${ROOT}/absent`), 404, "evaluator_not_found");
    await refusal(await call("GET", `${ROOT}/absent/versions/1`), 404, "evaluator_not_found");
    await refusal(await call("GET", `${route}/versions/99`), 404, "version_not_found");
  });

  it.each([
    [{ ...request, name: "Bad.Name" }, "$.name"],
    [{ name: "check" }, "$.judge"],
    [{ ...request, judge: { kind: "unknown" } }, "$.judge.kind"],
    [{ ...request, judge: { kind: "output.regex", params: { pattern: "[unclosed" } } }, "$.judge.params.pattern"],
    [{ ...request, judge: { kind: "output.regex", params: { pattern: "ok", flags: "invalid" } } }, "$.judge.params.flags"],
    [{ ...request, description: "line\nnext" }, "$.description"],
    [{ ...request, extra: true }, "$.extra"]
  ])("refuses an invalid body with invalid_evaluator and its path", async (body, at) => {
    const { call } = await serve();
    await refusal(await call("POST", ROOT, body), 400, "invalid_evaluator", String(at));
  });

  it.each([
    [{ kind: "output.contains", params: { txt: "hello" } }, '$.judge.params.txt: output.contains does not read "txt"; it takes text, all or any'],
    [{ kind: "workflow.status", params: { state: "succeeded" } }, '$.judge.params.state: workflow.status does not read "state"; it takes status'],
    [{ kind: "workflow.max_supersteps", params: { max: "ten" } }, "$.judge.params.max: must be a number of at least 0"],
    [{ kind: "output.contains" }, "$.judge.params: output.contains needs text, all or any"]
  ])("refuses a check whose settings its kind does not read when it is saved, and keeps nothing: %j", async (spec, message) => {
    const { call } = await serve();
    const body = await refusal(await call("POST", ROOT, { ...request, judge: spec }), 400, "invalid_evaluator");
    expect(body.error.message).toBe(message);
    expect(parseStudioEvaluatorList(await (await call("GET")).json())).toEqual({ evaluators: [], total: 0 });
    // The name is still free for the right one, which becomes version 1; a reference check needs no text of its own.
    expect(await create(call)).toMatchObject({ version: 1 });
    expect(await create(call, { name: "same-answer", judge: { kind: "output.exact", usesReference: true } })).toMatchObject({ version: 1 });
  });

  it("still lists and reads a check with a misspelled setting that was kept before, and takes the repaired one as the next version", async () => {
    const { call, store } = await serve();
    await create(call);
    const wrong = { kind: "output.contains", params: { txt: "hello" } };
    store.sqlite.prepare("UPDATE studio_evaluators SET judge_json = ?, judge_key = ? WHERE name = ?").run(JSON.stringify(wrong), studioEvaluatorJudgeKey(wrong as never), request.name);
    expect(parseStudioEvaluatorList(await (await call("GET")).json())).toMatchObject({ total: 1, evaluators: [{ version: 1, judge: wrong }] });
    // Sent again as it is, it is the version that is there: nothing is written, so nothing is refused.
    expect(await create(call, { ...request, judge: wrong }, 200)).toMatchObject({ version: 1 });
    await refusal(await call("POST", ROOT, { ...request, judge: { ...wrong, params: { txt: "bye" } } }), 400, "invalid_evaluator", "$.judge.params.txt");
    expect(await create(call)).toMatchObject({ version: 2, judge });
  });

  it("refuses mcpServers inside judge.params with 400 mcp_servers_not_allowed", async () => {
    const { call } = await serve();
    const res = await call("POST", ROOT, {
      name: "qa-mcp",
      judge: { kind: "output.contains", params: { text: "a", mcpServers: { x: 1 } } }
    });
    await refusal(res, 400, "mcp_servers_not_allowed");
    expect(parseStudioEvaluatorList(await (await call("GET")).json())).toEqual({ evaluators: [], total: 0 });
  });

  it("refuses malformed JSON, names, versions and pagination rather than coercing them", async () => {
    const { call, url } = await serve();
    await refusal(await fetch(url + ROOT, withStudioToken(TOKEN, { method: "POST", body: "{" })), 400, "invalid_evaluator", "$");
    for (const route of ["/Bad", "/bad.name", "/check/versions/0", "/check/versions/1.5", "/check/versions/1e2"]) {
      await refusal(await call("GET", ROOT + route), 400, "invalid_evaluator");
    }
    for (const query of ["limit=-1", "offset=1.5", "limit=", "offset=9007199254740992", "limit=1&limit=2", "extra=1"]) {
      await refusal(await call("GET", `${ROOT}?${query}`), 400, "invalid_evaluator");
    }
  });

  it("accepts a 65536-byte judge and refuses a larger UTF-8 judge with payload_too_large", async () => {
    const { call } = await serve();
    const empty = { kind: "output.contains", params: { text: "" } };
    const overhead = new TextEncoder().encode(JSON.stringify(empty)).byteLength;
    await create(call, { ...request, judge: { ...empty, params: { text: "x".repeat(65536 - overhead) } } });
    for (const text of ["x".repeat(65537 - overhead), "é".repeat(32768)]) {
      await refusal(await call("POST", ROOT, { ...request, judge: { ...empty, params: { text } } }), 413, "payload_too_large", "$.judge");
    }
  });

  it("keeps the generic request-body cap ahead of evaluator parsing", async () => {
    const { call } = await serve(128);
    const response = await call("POST", ROOT, { ...request, judge: { ...judge, params: { text: "x".repeat(1024) } } });
    expect(response.status).toBe(413);
    expect(await response.text()).not.toContain("judge JSON exceeds 65536");
  });

  it("receipts create and delete through the shared wrapper and removes every version", async () => {
    const writes = STUDIO_ROUTES.filter((route) => ["createEvaluator", "deleteEvaluator"].includes(route.operationId ?? ""));
    expect(writes).toHaveLength(2);
    const wrapped = withStudioWriteReceipts(writes);
    wrapped.forEach((route, index) => expect(route.handle).not.toBe(writes[index]!.handle));
    const { call } = await serve();
    const created = await call("POST", ROOT, request);
    expect(created.status).toBe(201);
    const createReceipt = created.headers.get(STUDIO_RECEIPT_HEADER);
    expect(createReceipt).toBeTruthy();
    await create(call, { ...request, description: "second" });
    const deleted = await call("DELETE", `${ROOT}/${request.name}`);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ protocol: 1, evaluator: request.name, versions: 2 });
    const deleteReceipt = deleted.headers.get(STUDIO_RECEIPT_HEADER);
    expect(deleteReceipt).toBeTruthy();
    expect(deleteReceipt).not.toBe(createReceipt);
    const receipts = await (await call("GET", "/studio/v1/receipts")).text();
    expect(receipts).toContain(createReceipt!);
    expect(receipts).toContain(deleteReceipt!);
    expect(receipts).toContain('"operationId":"createEvaluator"');
    expect(receipts).toContain('"operationId":"deleteEvaluator"');
    for (const route of [`${ROOT}/${request.name}`, `${ROOT}/${request.name}/versions/1`, `${ROOT}/${request.name}/versions/2`]) {
      await refusal(await call("GET", route), 404, "evaluator_not_found");
    }
    const missing = await call("DELETE", `${ROOT}/${request.name}`);
    await refusal(missing, 404, "evaluator_not_found");
    expect(missing.headers.get(STUDIO_RECEIPT_HEADER)).toBeNull();
    expect(parseStudioEvaluatorList(await (await call("GET")).json())).toEqual({ evaluators: [], total: 0 });
  });

  it("allocates distinct versions atomically and preserves definitions across reopening the dev store", async () => {
    const first = await serve();
    const rows = await Promise.all(Array.from({ length: 6 }, (_, index) => create(first.call, { ...request, description: `version-${index}` })));
    expect(rows.map((row) => row.version).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
    await first.close();
    const second = await first.reopen();
    expect(parseStudioEvaluatorVersion(await (await second.call("GET", `${ROOT}/${request.name}`)).json()).version).toBe(6);
    for (const row of rows) {
      expect(parseStudioEvaluatorVersion(await (await second.call("GET", `${ROOT}/${request.name}/versions/${row.version}`)).json())).toEqual(row);
    }
  });
});
