import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseStudioRunFeedback, parseStudioRunFeedbackCreated, parseStudioRunFeedbackDeleted, parseStudioRunFeedbackList, StudioClient, STUDIO_LOCAL_ACTOR, STUDIO_RECEIPT_HEADER, withStudioToken } from "@omega/studio-protocol";
import { sqliteTransaction } from "../store/sqlite.js";
import { studioRunFeedback } from "./feedback-store.js";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { STUDIO_ROUTES } from "../routes/index.js";
import { withStudioWriteReceipts } from "../receipts/write-receipts.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve(mode?: "serve") {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-run-feedback-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const location = path.join(dir, "studio.sqlite");
  const open = async () => {
    const store = await StudioDevStore.open({ location });
    const server = await startStudioServer({ project, devStore: store, ...(mode === undefined ? {} : { identity: { mode } }) });
    let closed = false;
    const close = async () => { if (!closed) { closed = true; await server.close(); store.close(); } };
    cleanups.push(close);
    const api = new StudioClient({ baseUrl: server.url, token: server.token });
    const call = (method: string, route: string, body?: unknown, actor?: string, extra: Record<string, string> = {}) => fetch(server.url + route, withStudioToken(server.token, {
      method, headers: { ...extra, ...(actor === undefined ? {} : { "x-omega-actor": actor }), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    }));
    return { store, api, call, close };
  };
  const f = await open();
  // Under omega serve the front decides the run's assistant and sends that with the start; a router run has no preset.
  const run = mode === "serve"
    ? await (await f.call("POST", "/studio/v1/runs", { entry: "router", input: { question: "Which lane?" } }, undefined,
      { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) })).json() as { id: string }
    : await f.api.run({ entry: "router", input: { question: "Which lane?" } });
  return { ...f, run, root: `/studio/v1/runs/${encodeURIComponent(run.id)}/feedback`, reopen: open };
}
async function refusal(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code, message: expect.any(String) } });
}

describe("human feedback on a stored run", () => {
  it("stores feedback, receipts the write with the actor and lists newest first across reopen", async () => {
    const f = await serve();
    const response = await f.call("POST", f.root, { key: "thumbs", value: true, comment: "good" });
    expect(response.status).toBe(201);
    const first = parseStudioRunFeedbackCreated(await response.json()).feedback;
    expect(first).toMatchObject({ runId: f.run.id, key: "thumbs", value: true, comment: "good", actor: STUDIO_LOCAL_ACTOR });
    const receipt = response.headers.get(STUDIO_RECEIPT_HEADER);
    expect(receipt).toBeTruthy();
    const receipts = await (await f.call("GET", "/studio/v1/receipts")).text();
    expect(receipts).toContain(receipt!);
    expect(receipts).toContain('"operationId":"addRunFeedback"');
    const second = await f.api.addRunFeedback(f.run.id, { key: "correctness", score: 0.5 });
    expect((await f.api.listRunFeedback(f.run.id)).feedback).toEqual([second, first]);
    const routes = STUDIO_ROUTES.filter((route) => route.operationId === "addRunFeedback" || route.operationId === "deleteRunFeedback");
    expect(routes).toHaveLength(2);
    for (const route of routes) expect(withStudioWriteReceipts([route])[0]!.handle).not.toBe(route.handle);
    await f.close();
    const reopened = await f.reopen();
    expect(parseStudioRunFeedbackList(await (await reopened.call("GET", f.root)).json()).feedback).toEqual([second, first]);
  }, 30_000);

  it("returns not_found for an unknown run on every operation", async () => {
    const f = await serve();
    await refusal(await f.call("POST", "/studio/v1/runs/absent/feedback", { key: "thumbs", value: true }), 404, "not_found");
    await refusal(await f.call("GET", "/studio/v1/runs/absent/feedback"), 404, "not_found");
    await refusal(await f.call("DELETE", "/studio/v1/runs/absent/feedback/x"), 404, "not_found");
    await refusal(await f.call("DELETE", `${f.root}/absent`), 404, "not_found");
  }, 30_000);

  it("refuses invalid feedback before storing it", async () => {
    const f = await serve();
    for (const body of [{}, { key: "bad key" }, { key: "k", score: "1" }, { key: "k", extra: 1 }]) await refusal(await f.call("POST", f.root, body), 400, "invalid_request");
    expect((await f.api.listRunFeedback(f.run.id)).feedback).toEqual([]);
  }, 30_000);

  it("deletes only the caller's own feedback and receipts the delete", async () => {
    const f = await serve("serve");
    const mine = parseStudioRunFeedbackCreated(await (await f.call("POST", f.root, { key: "thumbs", value: "up" }, "user:alice")).json()).feedback;
    expect(mine.actor).toBe("user:alice");
    await refusal(await f.call("DELETE", `${f.root}/${mine.id}`, undefined, "user:bob"), 403, "feedback_not_owned");
    expect((await f.api.listRunFeedback(f.run.id)).feedback).toHaveLength(1);
    const deleted = await f.call("DELETE", `${f.root}/${mine.id}`, undefined, "user:alice");
    expect(deleted.status).toBe(200);
    expect(deleted.headers.get(STUDIO_RECEIPT_HEADER)).toBeTruthy();
    expect(parseStudioRunFeedbackDeleted(await deleted.json())).toEqual({ protocol: "studio-run-feedback/1", id: mine.id, runId: f.run.id, deleted: true });
    expect(await (await f.call("GET", "/studio/v1/receipts")).text()).toContain('"operationId":"deleteRunFeedback"');
    expect((await f.api.listRunFeedback(f.run.id)).feedback).toEqual([]);
    await refusal(await f.call("DELETE", `${f.root}/${mine.id}`, undefined, "user:alice"), 404, "not_found");
  }, 30_000);

  it("under omega serve, refuses a write that names no identified caller and stores nothing", async () => {
    const f = await serve("serve");
    const actorless = [undefined, "user", STUDIO_LOCAL_ACTOR, "dispatch.v1.not-base64-json", ""];
    for (const actor of actorless) await refusal(await f.call("POST", f.root, { key: "thumbs", value: true }, actor), 403, "actor_required");
    // Read through the API: a refused write must not create a row, and the store makes its table lazily.
    expect((await f.api.listRunFeedback(f.run.id)).feedback).toEqual([]);
    const alice = parseStudioRunFeedbackCreated(await (await f.call("POST", f.root, { key: "thumbs", value: "up" }, "user:alice")).json()).feedback;
    for (const actor of actorless) await refusal(await f.call("DELETE", `${f.root}/${alice.id}`, undefined, actor), 403, "actor_required");
    expect((await f.api.listRunFeedback(f.run.id)).feedback.map((item) => item.id)).toEqual([alice.id]);
  }, 30_000);

  it("marks each listed item mine only for the caller that wrote it", async () => {
    const f = await serve("serve");
    const posted = await f.call("POST", f.root, { key: "thumbs", value: true }, "user:alice");
    const alice = (await posted.json() as { feedback: { id: string; mine?: unknown } }).feedback;
    expect(alice.mine).toBe(true);
    const bob = (await (await f.call("POST", f.root, { key: "thumbs", value: false }, "user:bob")).json() as { feedback: { id: string } }).feedback;
    const mine = async (actor?: string) => Object.fromEntries(((await (await f.call("GET", f.root, undefined, actor)).json()) as { feedback: Array<{ id: string; mine?: unknown }> })
      .feedback.map((item) => [item.id, item.mine]));
    expect(await mine("user:alice")).toEqual({ [alice.id]: true, [bob.id]: false });
    expect(await mine("user:bob")).toEqual({ [alice.id]: false, [bob.id]: true });
    expect(await mine()).toEqual({ [alice.id]: false, [bob.id]: false });
    expect(await mine("user")).toEqual({ [alice.id]: false, [bob.id]: false });
    const dev = await serve();
    const local = (await (await dev.call("POST", dev.root, { key: "thumbs", value: true })).json() as { feedback: { id: string } }).feedback;
    const listed = await (await dev.call("GET", dev.root)).json() as { feedback: unknown[] };
    expect(listed.feedback).toEqual([expect.objectContaining({ id: local.id, actor: STUDIO_LOCAL_ACTOR, mine: true })]);
  }, 30_000);

  it("refuses a new item once the run holds the most feedback one run can hold", async () => {
    const f = await serve();
    const store = studioRunFeedback(f.store);
    sqliteTransaction(f.store.sqlite, () => {
      for (let index = 0; index < 1000; index += 1) store.save({
        protocol: "studio-run-feedback/1", id: `feedback_seed_${index}`, runId: f.run.id, key: "thumbs", score: null, value: true, comment: null, correction: null, source: "api", actor: STUDIO_LOCAL_ACTOR, createdAt: "2026-11-19T00:00:00.000Z"
      });
    });
    await refusal(await f.call("POST", f.root, { key: "thumbs", value: false }), 409, "feedback_limit");
    expect(f.store.sqlite.prepare("SELECT id FROM studio_run_feedback WHERE run_id = ?").all(f.run.id)).toHaveLength(1000);
    expect((await f.call("DELETE", `${f.root}/feedback_seed_0`)).status).toBe(200);
    expect((await f.call("POST", f.root, { key: "thumbs", value: false })).status).toBe(201);
  }, 30_000);

  it("filters the run list by feedback key and value and refuses bad filters", async () => {
    const f = await serve();
    const other = await f.api.run({ entry: "router", input: { question: "Which lane?" } });
    await f.api.addRunFeedback(f.run.id, { key: "thumbs", value: true });
    await f.api.addRunFeedback(other.id, { key: "thumbs", value: false });
    await f.api.addRunFeedback(other.id, { key: "correctness", score: 1 });
    const ids = async (query: string) => ((await (await f.call("GET", `/studio/v1/runs?${query}`)).json()) as { runs: Array<{ id: string }> }).runs.map((run) => run.id).sort();
    expect(await ids("feedbackKey=thumbs")).toEqual([f.run.id, other.id].sort());
    expect(await ids("feedbackKey=thumbs&feedbackValue=true")).toEqual([f.run.id]);
    expect(await ids("feedbackKey=thumbs&feedbackValue=false")).toEqual([other.id]);
    expect(await ids("feedbackKey=correctness")).toEqual([other.id]);
    expect(await ids("feedbackKey=missing")).toEqual([]);
    for (const query of ["feedbackValue=true", "feedbackKey=", "feedbackKey=bad%20key", "feedbackKey=a&feedbackKey=b"]) {
      const response = await f.call("GET", `/studio/v1/runs?${query}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "invalid_request", details: { field: expect.stringMatching(/^feedback/) } } });
    }
    expect((await f.call("GET", "/studio/v1/threads/none/runs?feedbackKey=thumbs")).status).toBe(400);
  }, 30_000);

  it("physically cascades feedback when a run is deleted", async () => {
    const f = await serve();
    await f.api.addRunFeedback(f.run.id, { key: "thumbs", value: true });
    expect(f.store.sqlite.prepare("SELECT id FROM studio_run_feedback WHERE run_id = ?").all(f.run.id)).toHaveLength(1);
    expect(f.store.deleteRuns([f.run.id]).deleted).toEqual([f.run.id]);
    expect(f.store.sqlite.prepare("SELECT id FROM studio_run_feedback WHERE run_id = ?").all(f.run.id)).toEqual([]);
  }, 30_000);
});

describe("run feedback r4: the fi-cli parity contract", () => {
  const nulls = { score: null, value: null, comment: null, correction: null };
  it("feedback takes a correction and a boolean score and returns unsent fields as null", async () => {
    const f = await serve();
    const correction = { answer: "lane B", steps: [1, 2, { nested: null }] };
    const posted = await f.call("POST", f.root, { key: "correctness", score: true, correction });
    expect(posted.status).toBe(201);
    expect((await posted.json() as { feedback: unknown }).feedback).toMatchObject({ protocol: "studio-run-feedback/1", key: "correctness", score: true, correction, value: null, comment: null, source: "api" });
    const bare = (await (await f.call("POST", f.root, { key: "thumbs", comment: "ok" })).json() as { feedback: unknown }).feedback;
    expect(bare).toMatchObject({ ...nulls, comment: "ok", key: "thumbs" });
    const listed = await (await f.call("GET", f.root)).json() as { feedback: Array<Record<string, unknown>> };
    expect(listed.feedback[0]).toMatchObject({ key: "thumbs", score: null, value: null, correction: null });
    // The widened bounds: a 128-character key, a 10000-character value and comment.
    expect((await f.call("POST", f.root, { key: "k".repeat(128), value: "v".repeat(10_000), comment: "c".repeat(10_000) })).status).toBe(201);
    expect((await f.call("POST", f.root, { key: "k", score: null, value: null })).status).toBe(400);
    for (const body of [{ key: "k" }, { key: "k".repeat(129), value: 1 }, { key: "k", value: "v".repeat(10_001) }, { key: "k", comment: "" },
      { key: "k", comment: "c".repeat(10_001) }, { key: "k", extra: 1 }, { key: "k", source: "eval", value: 1 }, { key: "k", score: "1" },
      { key: "k", correction: "x".repeat(65_536) }]) {
      await refusal(await f.call("POST", f.root, body), 400, "invalid_request");
    }
    expect((await f.call("POST", f.root, { key: "k", correction: "x".repeat(65_000) })).status).toBe(201);
  }, 30_000);

  it("the list filters by key and pages with a cursor, newest first", async () => {
    const f = await serve();
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      ids.push(((await (await f.call("POST", f.root, { key: index % 2 === 0 ? "even" : "odd", score: index })).json()) as { feedback: { id: string } }).feedback.id);
    }
    const page = async (query: string) => (await (await f.call("GET", `${f.root}${query}`)).json()) as { feedback: Array<{ id: string }>; nextCursor: string | null };
    const first = await page("?limit=2");
    expect(first.feedback.map((item) => item.id)).toEqual([ids[4], ids[3]]);
    expect(typeof first.nextCursor).toBe("string");
    const second = await page(`?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`);
    expect(second.feedback.map((item) => item.id)).toEqual([ids[2], ids[1]]);
    const third = await page(`?limit=2&cursor=${encodeURIComponent(second.nextCursor!)}`);
    expect(third).toMatchObject({ feedback: [{ id: ids[0] }], nextCursor: null });
    const even = await page("?key=even&limit=2");
    expect(even.feedback.map((item) => item.id)).toEqual([ids[4], ids[2]]);
    expect((await page(`?key=even&limit=2&cursor=${encodeURIComponent(even.nextCursor!)}`)).feedback.map((item) => item.id)).toEqual([ids[0]]);
    expect((await page("?key=absent")).feedback).toEqual([]);
    expect((await page("")).feedback).toHaveLength(5);
    expect((await page("")).nextCursor).toBeNull();
    for (const query of ["?limit=0", "?limit=201", "?limit=x", "?limit=1.5", "?cursor=garbage", "?key=bad%20key"]) await refusal(await f.call("GET", `${f.root}${query}`), 400, "invalid_request");
    expect((await f.call("GET", `${f.root}?limit=200`)).status).toBe(200);
    await refusal(await f.call("GET", "/studio/v1/runs/absent/feedback?limit=2"), 404, "not_found");
  }, 30_000);

  it("the same Idempotency-Key replays the first answer and refuses a different body with 422", async () => {
    const f = await serve();
    const key = { "idempotency-key": "feedback-key-1" };
    const first = await f.call("POST", f.root, { key: "thumbs", value: true }, undefined, key);
    expect(first.status).toBe(201);
    const firstBody = await first.json();
    const replay = await f.call("POST", f.root, { key: "thumbs", value: true }, undefined, key);
    expect(replay.status).toBe(201);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(firstBody);
    await refusal(await f.call("POST", f.root, { key: "thumbs", value: false }, undefined, key), 422, "idempotency_conflict");
    expect((await f.api.listRunFeedback(f.run.id)).feedback).toHaveLength(1);
  }, 30_000);

  it("API writes say source api and the Studio page says studio", async () => {
    const f = await serve();
    const api = (await (await f.call("POST", f.root, { key: "thumbs", value: true })).json() as { feedback: { source: string } }).feedback;
    expect(api.source).toBe("api");
    const page = (await (await f.call("POST", f.root, { key: "thumbs", value: true }, undefined, { "x-omega-feedback-source": "studio" })).json() as { feedback: { source: string } }).feedback;
    expect(page.source).toBe("studio");
    // eval is reserved: a caller cannot claim it, and an unknown label is an API write.
    for (const label of ["eval", "other"]) {
      expect(((await (await f.call("POST", f.root, { key: "thumbs", value: true }, undefined, { "x-omega-feedback-source": label })).json()) as { feedback: { source: string } }).feedback.source).toBe("api");
    }
    const viaClient = await f.api.addRunFeedback(f.run.id, { key: "thumbs", value: 1 }, { source: "studio" });
    expect(viaClient.source).toBe("studio");
    expect((await f.api.listRunFeedback(f.run.id)).feedback.map((item) => item.source)).toEqual(["studio", "api", "api", "studio", "api"]);
  }, 30_000);
});

describe("run feedback r5: the 201 wrapper", () => {
  it("POST feedback answers 201 with {protocol, feedback}", async () => {
    const f = await serve();
    const response = await f.call("POST", f.root, { key: "thumbs", value: true, comment: "good" });
    expect(response.status).toBe(201);
    const body = await response.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["feedback", "protocol"]);
    expect(body.protocol).toBe("studio-run-feedback/1");
    expect(body.feedback).toMatchObject({ protocol: "studio-run-feedback/1", runId: f.run.id, key: "thumbs", value: true, comment: "good", score: null, correction: null, source: "api", mine: true });
    const listed = await (await f.call("GET", f.root)).json() as { feedback: Array<{ id: string }> };
    expect(listed.feedback[0]!.id).toBe((body.feedback as { id: string }).id);
  }, 30_000);

  it("an idempotent replay returns the same 201 wrapper", async () => {
    const f = await serve();
    const key = { "idempotency-key": "feedback-wrapper-1" };
    const first = await f.call("POST", f.root, { key: "thumbs", value: true }, undefined, key);
    const firstBody = await first.json();
    const replay = await f.call("POST", f.root, { key: "thumbs", value: true }, undefined, key);
    expect([first.status, replay.status]).toEqual([201, 201]);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    const replayBody = await replay.json() as Record<string, unknown>;
    expect(replayBody).toEqual(firstBody);
    expect(Object.keys(replayBody).sort()).toEqual(["feedback", "protocol"]);
  }, 30_000);
});
