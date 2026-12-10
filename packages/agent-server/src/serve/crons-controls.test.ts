// A cron's controls beyond the run request (LangGraph's crons.create end_time, config, context, interrupt_before and
// interrupt_after): the end time stops the schedule, the rest ride each firing's run. Real SQLite; only Studio's HTTP is replaced.
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { StudioCronScheduler, StudioDevStore, type StudioProject } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServeAuthHandlers } from "./auth/actions.js";
import { serveCrons } from "./crons.js";
import type { ServeMountContext } from "./mounts/types.js";

const AT = Date.parse("2026-11-12T10:00:30.000Z");
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function fixture(auth?: ServeAuthHandlers, runEvents = true) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-cron-controls-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  let sequence = 0;
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ id: `run_${++sequence}`, status: "queued", threadId: null }), { status: 202 }));
  vi.stubGlobal("fetch", fetcher);
  const time = { now: AT };
  const crons = serveCrons({
    devStore, upstream: { host: "127.0.0.1", port: 9876, token: "synthetic-loopback-cron-token" }, clock: () => time.now, checkRun: true, runEvents,
    tokenDigest: "ab".repeat(32), project: () => ({ entries: [{ id: "greet" }] } as unknown as StudioProject), ...(auth === undefined ? {} : { auth })
  });
  cleanups.push(() => crons.stop());
  const call = async (method: string, pathname: string, body?: unknown) => {
    const text = body === undefined ? "" : JSON.stringify(body);
    const req = Object.assign(Readable.from(text === "" ? [] : [Buffer.from(text)]), { headers: {}, rawHeaders: [] }) as unknown as IncomingMessage;
    let answer: { status: number; body: any } | undefined;
    const context = {
      req, res: { headersSent: false, destroyed: false }, method, pathname, cors: {}, principal: { kind: "user", id: "alice" },
      sendJson: (status: number, result: unknown) => { answer = { status, body: result }; },
      sendError: (status: number, code: string, message: string) => { answer = { status, body: { error: { code, message } } }; }
    } as unknown as ServeMountContext;
    await crons.mount.handle(context);
    expect(answer).toBeDefined();
    return answer!;
  };
  const posted = () => fetcher.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)));
  return { crons, time, call, posted, fetcher };
}

const BASE = { schedule: "* * * * *", entry: "greet", input: { name: "x" } };

describe("cron end time", () => {
  it("stops the schedule at endTime: the last firing is the one before it, then the cron has no next run", async () => {
    const { crons, time, call, fetcher } = await fixture();
    const made = await call("POST", "/studio/v1/crons", { ...BASE, endTime: "2026-11-12T10:01:30Z" });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ endTime: "2026-11-12T10:01:30.000Z", nextRunAt: "2026-11-12T10:01:00.000Z" });
    const scheduler = new StudioCronScheduler({ store: crons.store, clock: () => time.now, fire: async () => ({ runId: "run_x" }) });
    time.now = Date.parse("2026-11-12T10:01:00.500Z");
    scheduler.tick(); await scheduler.idle();
    expect(crons.store.firings(made.body.id).length).toBe(1);
    expect((await call("GET", `/studio/v1/crons/${made.body.id}`)).body).toMatchObject({ nextRunAt: null, paused: false });
    time.now = Date.parse("2026-11-12T10:05:00Z");
    scheduler.tick(); await scheduler.idle();
    expect(crons.store.firings(made.body.id).length).toBe(1);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("takes an offset or a zone-less time (read as UTC), refuses anything else, and shows no endTime when there is none", async () => {
    const { call } = await fixture();
    const offset = await call("POST", "/studio/v1/crons", { ...BASE, endTime: "2026-12-01T12:00:00+02:00" });
    expect(offset.body.endTime).toBe("2026-12-01T10:00:00.000Z");
    const naive = await call("POST", "/studio/v1/crons", { ...BASE, endTime: "2026-12-01T12:00:00" });
    expect(naive.body.endTime).toBe("2026-12-01T12:00:00.000Z");
    for (const bad of ["soon", 5, "2026-12-01", ""]) {
      const refused = await call("POST", "/studio/v1/crons", { ...BASE, endTime: bad });
      expect(refused.status, String(bad)).toBe(400);
      expect(refused.body.error.message).toContain("endTime");
    }
    expect(Object.hasOwn((await call("POST", "/studio/v1/crons", BASE)).body, "endTime")).toBe(false);
  });

  it("update sets, moves and clears it; moving it past the next time brings a finished cron back", async () => {
    const { call } = await fixture();
    const made = await call("POST", "/studio/v1/crons", { ...BASE, endTime: "2026-11-12T10:00:45Z" });
    expect(made.body.nextRunAt).toBeNull();
    const moved = await call("PATCH", `/studio/v1/crons/${made.body.id}`, { endTime: "2026-11-12T11:00:00Z" });
    expect(moved.body).toMatchObject({ endTime: "2026-11-12T11:00:00.000Z", nextRunAt: "2026-11-12T10:01:00.000Z" });
    const cleared = await call("PATCH", `/studio/v1/crons/${made.body.id}`, { endTime: null });
    expect(Object.hasOwn(cleared.body, "endTime")).toBe(false);
    expect(cleared.body.nextRunAt).toBe("2026-11-12T10:01:00.000Z");
    expect((await call("PATCH", `/studio/v1/crons/${made.body.id}`, { endTime: "nope" })).status).toBe(400);
  });
});

describe("cron config, context and breakpoints", () => {
  it("each firing's run carries config.configurable and context as metadata, and the breakpoints; no control leaks", async () => {
    const { call, posted } = await fixture();
    const made = await call("POST", "/studio/v1/crons", { ...BASE, metadata: { team: "a" }, config: { configurable: { tone: "dry" } },
      context: { region: "eu" }, breakpoints: { before: ["draft"], after: ["send"] }, endTime: "2030-01-01T00:00:00Z" });
    expect(made.status).toBe(201);
    expect(JSON.stringify(made.body)).not.toContain("dry");
    expect((await call("POST", `/studio/v1/crons/${made.body.id}/run`, {})).status).toBe(202);
    const [run] = posted();
    expect(run.metadata).toEqual({ team: "a", configurable: { tone: "dry" }, context: { region: "eu" } });
    expect(run.breakpoints).toEqual({ before: ["draft"], after: ["send"] });
    for (const key of ["config", "context", "endTime"]) expect(Object.hasOwn(run, key)).toBe(false);
    // The saved metadata still filters as the caller gave it.
    const found = await call("POST", "/studio/v1/crons/search", { metadata: { team: "a" } });
    expect(found.body.crons.length).toBe(1);
    expect((await call("POST", "/studio/v1/crons/search", { metadata: { configurable: { tone: "dry" } } })).body.crons.length).toBe(0);
  });

  it("update replaces config, context and breakpoints, and a later metadata update keeps config and context", async () => {
    const { call, posted } = await fixture();
    const made = await call("POST", "/studio/v1/crons", { ...BASE, config: { configurable: { tone: "dry" } } });
    const patched = await call("PATCH", `/studio/v1/crons/${made.body.id}`, { config: { configurable: { tone: "warm" } }, context: { region: "us" }, breakpoints: { before: ["a"] } });
    expect(patched.status).toBe(200);
    await call("PATCH", `/studio/v1/crons/${made.body.id}`, { metadata: { m: 1 } });
    await call("POST", `/studio/v1/crons/${made.body.id}/run`, {});
    expect(posted()[0]).toMatchObject({ metadata: { m: 1, configurable: { tone: "warm" }, context: { region: "us" } }, breakpoints: { before: ["a"] } });
  });

  it("refuses a config with a key other than configurable, and a context or config that is not an object, naming the field", async () => {
    const { call, fetcher } = await fixture();
    const extra = await call("POST", "/studio/v1/crons", { ...BASE, config: { recursion_limit: 5 } });
    expect(extra.status).toBe(400);
    expect(extra.body.error.message).toContain("config.recursion_limit");
    for (const [field, value] of [["config", []], ["config", { configurable: 3 }], ["context", "eu"], ["context", [1]]] as const) {
      const refused = await call("POST", "/studio/v1/crons", { ...BASE, [field]: value });
      expect(refused.status, `${field} ${JSON.stringify(value)}`).toBe(400);
      expect(refused.body.error.message).toContain(field);
    }
    const made = await call("POST", "/studio/v1/crons", BASE);
    expect((await call("PATCH", `/studio/v1/crons/${made.body.id}`, { context: 5 })).status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("cron update of webhook, durability, multitaskStrategy and onRunCompleted", () => {
  it("replaces webhook, durability and multitaskStrategy for later firings, and null clears the webhook", async () => {
    const { call, posted } = await fixture();
    const made = await call("POST", "/studio/v1/crons", { ...BASE, webhook: "https://hooks.example.com/a", durability: "sync", multitaskStrategy: "reject" });
    expect(made.body.webhook).toBe(true);
    const patched = await call("PATCH", `/studio/v1/crons/${made.body.id}`, { webhook: "https://hooks.example.com/b", durability: "exit", multitaskStrategy: "enqueue" });
    expect(patched.status).toBe(200);
    await call("POST", `/studio/v1/crons/${made.body.id}/run`, {});
    expect(posted()[0]).toMatchObject({ webhook: "https://hooks.example.com/b", durability: "exit", multitaskStrategy: "enqueue" });
    const cleared = await call("PATCH", `/studio/v1/crons/${made.body.id}`, { webhook: null });
    expect(Object.hasOwn(cleared.body, "webhook")).toBe(false);
    await call("POST", `/studio/v1/crons/${made.body.id}/run`, {});
    expect(posted()[1].webhook).toBeNull();
  });

  it("refuses a value the run request would refuse, naming the field, and changes nothing", async () => {
    const { call, posted } = await fixture();
    const made = await call("POST", "/studio/v1/crons", { ...BASE, durability: "sync" });
    for (const body of [{ durability: "sometimes" }, { multitaskStrategy: "later" }, { webhook: 5 }, { onRunCompleted: "archive" }]) {
      const refused = await call("PATCH", `/studio/v1/crons/${made.body.id}`, body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
    }
    await call("POST", `/studio/v1/crons/${made.body.id}/run`, {});
    expect(posted()[0]).toMatchObject({ durability: "sync" });
  });

  it("changes onRunCompleted on a cron that starts a new thread each firing, and refuses it on one that does not", async () => {
    const { call, crons } = await fixture();
    const fresh = await call("POST", "/studio/v1/crons", { ...BASE, newThread: true });
    expect(Object.hasOwn(fresh.body, "onRunCompleted")).toBe(false);
    const changed = await call("PATCH", `/studio/v1/crons/${fresh.body.id}`, { onRunCompleted: "delete" });
    expect(changed.body).toMatchObject({ newThread: true, onRunCompleted: "delete" });
    expect(crons.store.get(fresh.body.id)!.request.onRunCompleted).toBe("delete");
    const stateless = await call("POST", "/studio/v1/crons", BASE);
    const refused = await call("PATCH", `/studio/v1/crons/${stateless.body.id}`, { onRunCompleted: "keep" });
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toContain("onRunCompleted");
    expect(refused.body.error.message).toContain("newThread");
  });

  it("asks for threads:delete before a cron's runs delete their thread", async () => {
    const asked: string[] = [];
    const auth: ServeAuthHandlers = { "threads:delete": () => { asked.push("delete"); return { allow: false, status: 403, reason: "No thread deletes." }; } };
    const { call, crons } = await fixture(auth);
    const row = crons.store.create({ threadId: null, entryId: "greet", schedule: (await import("@omega/studio-protocol")).parseStudioCronSchedule("@hourly"),
      createdBy: "sha256:abababababab", request: { entry: "greet", input: 1, newThread: true } });
    const refused = await call("PATCH", `/studio/v1/crons/${row.id}`, { onRunCompleted: "delete" });
    expect(refused.status).toBe(403);
    expect(asked).toEqual(["delete"]);
    expect(crons.store.get(row.id)!.request.onRunCompleted).toBeUndefined();
  });
});

describe("cron update: webhook admission, breakpoint sides and end time days", () => {
  it("an update that sets a webhook is refused where create would refuse it, and one that clears a webhook still works", async () => {
    const withEvents = await fixture();
    const made = await withEvents.call("POST", "/studio/v1/crons", { ...BASE, webhook: "https://hooks.example.com/a" });
    expect(made.status).toBe(201);
    const bare = await fixture(undefined, false);
    const plain = await bare.call("POST", "/studio/v1/crons", BASE);
    expect((await bare.call("POST", "/studio/v1/crons", { ...BASE, webhook: "https://hooks.example.com/a" })).status).toBe(400);
    const refused = await bare.call("PATCH", `/studio/v1/crons/${plain.body.id}`, { webhook: "https://hooks.example.com/a" });
    expect(refused.status).toBe(400);
    expect(bare.crons.store.get(plain.body.id)!.request.webhook).toBeUndefined();
    const held = bare.crons.store.create({ threadId: null, entryId: "greet", schedule: (await import("@omega/studio-protocol")).parseStudioCronSchedule("@hourly"),
      createdBy: "sha256:abababababab", request: { entry: "greet", input: 1, webhook: "https://hooks.example.com/a" } });
    expect((await bare.call("PATCH", `/studio/v1/crons/${held.id}`, { webhook: null })).status).toBe(200);
  });

  it("an update of one breakpoint side keeps the other, and an empty list clears a side", async () => {
    const { call, crons } = await fixture();
    const made = await call("POST", "/studio/v1/crons", { ...BASE, breakpoints: { before: ["a"], after: ["b"] } });
    await call("PATCH", `/studio/v1/crons/${made.body.id}`, { breakpoints: { before: ["c"] } });
    expect(crons.store.get(made.body.id)!.request.breakpoints).toEqual({ before: ["c"], after: ["b"] });
    await call("PATCH", `/studio/v1/crons/${made.body.id}`, { breakpoints: { after: [] } });
    expect(crons.store.get(made.body.id)!.request.breakpoints).toEqual({ before: ["c"], after: [] });
  });

  it("refuses an endTime that names a day the month does not have", async () => {
    const { call } = await fixture();
    for (const bad of ["2026-02-30T00:00:00Z", "2026-04-31T10:00:00Z", "2026-13-01T00:00:00Z", "2026-01-01T24:30:00Z"]) {
      const refused = await call("POST", "/studio/v1/crons", { ...BASE, endTime: bad });
      expect(refused.status, bad).toBe(400);
      expect(refused.body.error.message).toContain("endTime");
    }
  });
});
