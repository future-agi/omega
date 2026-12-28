// Another program holds Studio's database file while a run works: a real file, a second connection with an unsaved change, the real
// server and routes. The run ends as interrupted when the file is free, and Studio says so in words a person can act on.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  SqliteWorkflowRunStore,
  tool,
  toolStep,
} from "@omega/core";
import { studioAuthorization } from "@omega/studio-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "./dev-store.js";
import { StudioIpcRemoteError, toIpcError } from "../worker/ipc.js";
import { isStoreHeld } from "./held-store.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A server on its own file whose one workflow works until `goOn`, and another program that can hold the file. */
async function desk() {
  const folder = await mkdtemp(path.join(tmpdir(), "omega-held-store-"));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  const location = path.join(folder, "studio.sqlite");
  const runs = await SqliteWorkflowRunStore.open(location, { timeoutMs: 30 });
  cleanups.push(() => runs.close());
  const store = await StudioDevStore.open({ location });
  cleanups.push(() => store.close());
  store.sqlite.exec("PRAGMA busy_timeout = 30");
  let goOn = () => {};
  const open = new Promise<void>((done) => (goOn = done));
  let calls = 0;
  const work = tool({
    name: "work",
    description: "Works.",
    inputSchema: { type: "object", properties: {} },
    execute: async () => {
      calls += 1;
      await open;
      return { done: true };
    },
  });
  const flow = defineWorkflow({
    id: "flow",
    name: "Flow",
    steps: [inputStep("in"), toolStep("work", work, { input: {} }), outputStep("out")],
  });
  const workflow = "workflow" in flow ? flow.workflow : flow;
  const app = createOmega({ tools: [work] });
  const entry = {
    id: "flow",
    kind: "workflow",
    label: "Flow",
    source: { module: "./flow.ts", export: "workflow" },
  };
  const server = await startStudioServer({
    project: {
      name: "p",
      root: folder,
      source: "manifest",
      secretValues: [],
      entries: [
        { ...entry, body: { workflow, agents: [], tools: [], fixture: { workflow, app } } },
      ],
    } as never,
    devStore: store,
  });
  cleanups.push(() => server.close());
  const call = async (
    method: string,
    route: string,
    body?: unknown,
    more: Record<string, string> = {},
  ) => {
    const answer = await fetch(`${server.url}/studio/v1${route}`, {
      method,
      headers: {
        authorization: studioAuthorization(server.token),
        "content-type": "application/json",
        ...more,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = (await answer.json()) as {
      id: string;
      status: string;
      error?: { code: string; message: string };
    };
    return { http: answer.status, ...value };
  };
  const other = new DatabaseSync(location);
  cleanups.push(() => other.close());
  return {
    call,
    goOn,
    calls: () => calls,
    hold: () => other.exec("BEGIN IMMEDIATE"),
    free: () => other.exec("ROLLBACK"),
  };
}

it("a run that is cut while the file is held shows as interrupted when it is free, and Continue finishes it", async () => {
  const { call, goOn, hold, free, calls } = await desk();
  const { id } = await call(
    "POST",
    "/runs",
    { entry: "flow", input: "x" },
    { prefer: "respond-async" },
  );
  await vi.waitFor(() => expect(calls()).toBe(1));
  hold();
  goOn();
  await vi.waitFor(async () => {
    const now = await call("GET", `/runs/${id}`);
    expect(now.http).toBe(503);
    expect(now.error).toMatchObject({ code: "storage_unavailable" });
    expect(now.error!.message).toContain("Another program was using Studio's database file");
    expect(now.error!.message).toContain("Continue goes on from its last saved step");
  });
  free();
  await vi.waitFor(
    async () =>
      expect(await call("GET", `/runs/${id}`)).toMatchObject({ http: 200, status: "interrupted" }),
    12_000,
  );
  expect(await call("POST", `/runs/${id}/continue`, {})).toMatchObject({
    http: 200,
    status: "succeeded",
  });
}, 30_000);

it("a request that cannot be saved says which file is held and what to do", async () => {
  const { call, hold, free } = await desk();
  hold();
  const refused = await call("POST", "/threads", { entryId: "flow" });
  expect(refused.http).toBe(503);
  expect(refused.error).toEqual({
    code: "storage_unavailable",
    message:
      "Another program is using Studio's database file right now (database is locked). Close that program, or wait until it has finished, then try again.",
    details: { retryable: true },
  });
  free();
  expect((await call("POST", "/threads", { entryId: "flow" })).http).toBe(201);
}, 30_000);

it("knows a held file also behind another error, and nothing else for one", () => {
  const busy = Object.assign(new Error("database is locked"), { errcode: 261 });
  expect(isStoreHeld(busy)).toBe(true);
  expect(isStoreHeld(new Error("Could not save", { cause: busy }))).toBe(true);
  // The project's code runs in a process of its own, and the error comes back from there.
  expect(isStoreHeld(new StudioIpcRemoteError(toIpcError(busy)))).toBe(true);
  expect(isStoreHeld(Object.assign(new Error("disk full"), { errcode: 13 }))).toBe(false);
  expect(isStoreHeld(new Error("database is locked"))).toBe(false);
  expect(isStoreHeld(undefined)).toBe(false);
});
