// A schedule that names a preset stores the incarnation of that preset when it is created, so a preset deleted and created
// again under the same id is another preset: a firing is skipped with preset_replaced and a manual start answers 409.
// Real SQLite storage, the cron mount and Studio's own HTTP run admission; no worker process and no model call.
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { startStudioServer, StudioDevStore, type StudioProject } from "@omega/studio";
import { parseStudioCronSchedule } from "@omega/studio-protocol";
import { afterEach, expect, it } from "vitest";
import type { ServeAuthHandlers } from "./auth/actions.js";
import { serveCronFire, serveCrons } from "./crons.js";
import type { ServeMountContext } from "./mounts/types.js";

const AT = "2026-11-12T10:00:30.000Z";
const LATER = "2026-11-12T10:05:00.000Z";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture(auth?: ServeAuthHandlers) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-cron-preset-incarnation-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const workflow = {
    id: "greet", name: "Greet", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [{ id: "input", kind: "input" as const }, { id: "final", kind: "output" as const }],
    edges: [{ id: "edge", source: "input", target: "final" }]
  };
  const project: StudioProject = {
    name: "cron-preset-incarnation", root: dir, source: "manifest", secretValues: [],
    entries: [{ id: "greet", kind: "workflow", label: "Greet", source: { module: "./greet.ts", export: "workflow" },
      body: { workflow, agents: [], tools: [], fixture: { workflow } } }]
  };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(() => server.close());
  const upstream = { host: server.host, port: server.port, token: server.token };
  const crons = serveCrons({
    devStore, project: () => project, upstream, clock: () => Date.parse(AT), checkRun: true,
    runEvents: false, tokenDigest: `sha256:${"ab".repeat(32)}`, ...(auth === undefined ? {} : { auth })
  });
  cleanups.push(() => crons.stop());
  const preset = (id: string, at = AT) => devStore.presets.create({
    id, entryId: "greet", name: `Setting ${id}`, description: null, config: { metadata: { team: id } }, note: null, makeDefault: false, at
  });
  const recreate = (id: string) => {
    devStore.sqlite.prepare("DELETE FROM studio_presets WHERE id = ?").run(id);
    devStore.sqlite.prepare("DELETE FROM studio_preset_versions WHERE preset_id = ?").run(id);
    return preset(id, LATER);
  };
  const call = async (method: string, pathname: string, body?: unknown) => {
    const text = body === undefined ? "" : JSON.stringify(body);
    const req = Object.assign(Readable.from(text === "" ? [] : [Buffer.from(text)]), { headers: {}, rawHeaders: [] }) as unknown as IncomingMessage;
    let answer: { status: number; body: any } | undefined;
    await crons.mount.handle({
      req, res: { headersSent: false, destroyed: false }, method, pathname, cors: {}, principal: { kind: "user", id: "cron-test" },
      sendJson: (status: number, result: unknown) => { answer = { status, body: result }; },
      sendError: (status: number, code: string, message: string) => { answer = { status, body: { error: { code, message } } }; }
    } as unknown as ServeMountContext);
    expect(answer).toBeDefined();
    return answer!;
  };
  const createCron = async (presetRef: unknown) => {
    const made = await call("POST", "/studio/v1/crons", { schedule: "@hourly", entry: "greet", input: { name: "Ada" }, preset: presetRef });
    expect([made.status, JSON.stringify(made.body)]).toEqual([201, JSON.stringify(made.body)]);
    return made.body.id as string;
  };
  let firings = 0;
  const fire = (id: string) => serveCronFire(upstream, crons.store, undefined, devStore.presets)({
    cron: crons.store.get(id)!, scheduledAt: AT, idempotencyKey: `cron-preset-incarnation.${id}.${++firings}`
  });
  return { devStore, crons, preset, recreate, call, createCron, fire };
}

it("a cron whose preset was deleted and re-created under the same id is skipped with preset_replaced", async () => {
  const f = await fixture();
  f.preset("p_team");
  const id = await f.createCron({ id: "p_team" });
  f.recreate("p_team");
  const outcome = await f.fire(id);
  expect(outcome).toEqual({ skipped: "preset_replaced" });
  expect(JSON.stringify(outcome)).not.toContain("p_team");
});

it("a preset kept as it was fires on each firing", async () => {
  const f = await fixture();
  const made = f.preset("p_team");
  const id = await f.createCron({ id: "p_team" });
  expect(f.crons.store.get(id)!.request.preset).toEqual({ id: "p_team", incarnation: made.incarnation });
  expect(await f.fire(id)).toMatchObject({ runId: expect.any(String) });
  expect(await f.fire(id)).toMatchObject({ runId: expect.any(String) });
});

it("a legacy cron without an incarnation still fires", async () => {
  const f = await fixture();
  f.preset("p_team");
  const cron = f.crons.store.create({
    threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("@hourly"), createdBy: `sha256:${"ab".repeat(32)}`,
    request: { entry: "greet", input: { name: "Ada" }, preset: { id: "p_team" } }
  });
  f.recreate("p_team");
  expect(await f.fire(cron.id)).toMatchObject({ runId: expect.any(String) });
});

it("a caller-given incarnation is kept", async () => {
  const f = await fixture();
  const first = f.preset("p_team");
  const id = await f.createCron({ id: "p_team", incarnation: "caller-given-incarnation" });
  expect(f.crons.store.get(id)!.request.preset).toEqual({ id: "p_team", incarnation: "caller-given-incarnation" });
  expect(await f.fire(id)).toEqual({ skipped: "preset_replaced" });
  const matching = await f.createCron({ id: "p_team", incarnation: first.incarnation });
  expect(f.crons.store.get(matching)!.request.preset).toEqual({ id: "p_team", incarnation: first.incarnation });
  expect(await f.fire(matching)).toMatchObject({ runId: expect.any(String) });
});

it("a manual start of a cron whose preset was re-created answers 409 preset_replaced", async () => {
  const f = await fixture();
  f.preset("p_team");
  const id = await f.createCron({ id: "p_team" });
  f.recreate("p_team");
  const answer = await f.call("POST", `/studio/v1/crons/${id}/run`, {});
  expect([answer.status, answer.body.error?.code]).toEqual([409, "preset_replaced"]);
});

it("an update of other fields keeps the stored incarnation", async () => {
  const f = await fixture();
  const made = f.preset("p_team");
  const id = await f.createCron({ id: "p_team" });
  const updated = await f.call("PATCH", `/studio/v1/crons/${id}`, { input: { name: "Grace" } });
  expect([updated.status, JSON.stringify(updated.body)]).toEqual([200, JSON.stringify(updated.body)]);
  expect(f.crons.store.get(id)!.request).toMatchObject({ input: { name: "Grace" }, preset: { id: "p_team", incarnation: made.incarnation } });
  f.recreate("p_team");
  expect(await f.fire(id)).toEqual({ skipped: "preset_replaced" });
});

it("a create under auth handlers stores the incarnation of the preset the caller read", async () => {
  const f = await fixture({ "*": () => ({ allow: true }) });
  const made = f.preset("p_team");
  const id = await f.createCron({ id: "p_team" });
  expect(f.crons.store.get(id)!.request.preset).toEqual({ id: "p_team", incarnation: made.incarnation });
  f.recreate("p_team");
  expect(await f.fire(id)).toEqual({ skipped: "preset_replaced" });
});

it("the implicit assistant, preset null, an unknown preset and no preset store the request as given", async () => {
  const f = await fixture();
  const implicit = await f.createCron({ id: "greet" });
  expect(f.crons.store.get(implicit)!.request.preset).toEqual({ id: "greet" });
  const none = await f.createCron(null);
  expect(f.crons.store.get(none)!.request.preset).toBeNull();
  const unknown = await f.createCron({ id: "p_missing" });
  expect(f.crons.store.get(unknown)!.request.preset).toEqual({ id: "p_missing" });
  const made = await f.call("POST", "/studio/v1/crons", { schedule: "@hourly", entry: "greet", input: { name: "Ada" } });
  expect(made.status).toBe(201);
  expect(Object.hasOwn(f.crons.store.get(made.body.id)!.request, "preset")).toBe(false);
});
