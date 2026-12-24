// The swarm part of omega serve costs nothing until somebody uses a swarm: no file, no timer, no lease. The first request
// that needs the hub opens it, and a server that finds a swarm with work left goes on with it at its start.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWorkQueue, createWorkQueueSqliteEventStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { createSwarmHub, createSwarmMount } from "./mounts/swarm.js";
import type { ServeMountContext } from "./mounts/types.js";

const OPERATOR = "synthetic-operator-token-00000000000000000000";
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
let directory: string;
const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "omega-swarm-first-use-"));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

const store = (): string => path.join(directory, "runs.sqlite");
const swarmFile = (): string => `${store()}.swarm.sqlite`;
const swarmFiles = (): string[] => readdirSync(directory).filter((name) => name.includes("swarm"));

async function serve() {
  const server = await startAgentServer({
    projectPath: FIXTURE,
    token: OPERATOR,
    port: 0,
    storePath: store(),
    env: {},
  });
  let open = true;
  const close = async () => {
    if (open) await server.close();
    open = false;
  };
  cleanups.push(close);
  const post = async (route: string, token: string | undefined, body: unknown) => {
    const response = await fetch(`${server.url}/swarm/v1/${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { url: server.url, close, post };
}

/** One request to a mount without a server around it, and its answer. */
async function ask(
  mount: ReturnType<typeof createSwarmMount>["mount"],
  method: string,
  route: string,
  token?: string,
  body: unknown = {},
) {
  let status = 0;
  let code: string | undefined;
  const { Readable } = await import("node:stream");
  const req = Object.assign(Readable.from([JSON.stringify(body)]), {
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    socket: { remoteAddress: "127.0.0.1" },
  });
  await mount.handle({
    method,
    pathname: `/swarm/v1/${route}`,
    req,
    res: { headersSent: false, once: () => undefined },
    cors: {},
    sendJson: (sent: number) => {
      status = sent;
    },
    sendError: (sent: number, sentCode: string, message: string) => {
      status = sent;
      code = `${sentCode}: ${message}`;
    },
  } as unknown as ServeMountContext);
  return { status, code };
}

function mounted(
  options: Parameters<typeof createSwarmMount>[0] = {},
  warn?: (line: string) => void,
) {
  const made = createSwarmMount(
    { databasePath: swarmFile(), operatorToken: OPERATOR, ownerId: "server-b", ...options },
    warn,
  );
  cleanups.push(() => made.close());
  return made;
}

/** What a server leaves that stops with one member taken by a worker: the swarm goes on after a restart. */
async function leaveOpenRun(now?: () => number): Promise<void> {
  const hub = createSwarmHub({
    databasePath: swarmFile(),
    ownerId: "server-a",
    ...(now === undefined ? {} : { now }),
  });
  hub.createSwarm("alpha", "swarm-token");
  hub.enqueue({ swarmId: "alpha", nodeId: "n", subtaskId: "a", kind: "check", payload: {} });
  expect(await hub.lease({ swarmId: "alpha", workerId: "gone", waitMs: 0 })).toBeDefined();
  hub.close();
}

/** How many members the file has in a state, read beside the hub that has it open. */
const members = (state: "queued" | "leased"): number => {
  const queue = createWorkQueue({
    eventStore: createWorkQueueSqliteEventStore({ databasePath: swarmFile() }),
  });
  try {
    return queue.list({ state }).length;
  } finally {
    queue.close?.();
  }
};

describe("omega serve without a swarm", () => {
  it("makes no swarm file, also when it refuses swarm requests, and opens one with the first swarm", async () => {
    const server = await serve();
    for (const token of [undefined, "not-a-token"]) {
      expect((await server.post("swarms", token, { swarmId: "alpha" })).status).toBe(401);
      expect((await server.post("swarms/alpha/enqueue", token, {})).status).toBe(401);
      expect((await server.post("lease", token, { swarmId: "alpha" })).status).toBe(401);
    }
    for (const route of ["demand", "events", "members", "results", "receipts"])
      expect((await fetch(`${server.url}/swarm/v1/swarms/alpha/${route}`)).status, route).toBe(401);
    expect(swarmFiles()).toEqual([]);

    expect(
      await server.post("swarms", OPERATOR, { swarmId: "alpha", token: "swarm-token" }),
    ).toEqual({ status: 201, body: { swarmId: "alpha", token: "swarm-token" } });
    expect(existsSync(swarmFile())).toBe(true);
    const member = { nodeId: "n", subtaskId: "a", kind: "check", payload: {} };
    expect((await server.post("swarms/alpha/enqueue", OPERATOR, member)).status).toBe(202);
    await server.close();

    // The next server on this store has the swarm and its member.
    const next = await serve();
    const lease = await next.post("lease", "swarm-token", {
      swarmId: "alpha",
      workerId: "w",
      waitMs: 0,
    });
    expect(lease).toMatchObject({ status: 200, body: { lease: { item: { subtaskId: "a" } } } });
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "keeps the file for its own user when only mailboxes are used",
    async () => {
      const server = await serve();
      const response = await fetch(`${server.url}/agent-mailboxes`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${OPERATOR}` },
        body: JSON.stringify({
          id: "one",
          objective: "route work",
          participants: [
            { endpoint: { id: "alice", kind: "human" }, role: "main" },
            { endpoint: { id: "bob", kind: "human" }, role: "worker" },
          ],
        }),
      });
      expect(response.status).toBe(201);
      expect(swarmFiles()).toContain(path.basename(swarmFile()));
      for (const name of swarmFiles())
        expect(statSync(path.join(directory, name)).mode & 0o077, name).toBe(0);
    },
    60_000,
  );

  it("starts and serves when the swarm file cannot be made, and only the swarm routes say so", async () => {
    mkdirSync(swarmFile()); // a folder in the file's place
    const said = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const server = await serve();
    expect(said.mock.calls.map(([line]) => String(line)).join("")).toContain(
      "omega serve: The swarm store could not be opened",
    );
    said.mockRestore();
    expect((await fetch(`${server.url}/health`)).status).toBe(200);
    const refused = await server.post("swarms", OPERATOR, { swarmId: "alpha" });
    expect(refused).toMatchObject({ status: 503, body: { error: { code: "store_unavailable" } } });
    expect(JSON.stringify(refused.body)).not.toContain(directory);

    rmSync(swarmFile(), { recursive: true });
    expect((await server.post("swarms", OPERATOR, { swarmId: "alpha" })).status).toBe(201);
  }, 60_000);
});

describe("the hub behind the swarm routes", () => {
  it("has no timer and no hub until it is used, neither from the import nor from a mount", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    vi.resetModules();
    const { SERVE_MOUNTS } = await import("./mounts/index.js");
    expect(SERVE_MOUNTS.map(({ name }) => name)).toContain("swarm");
    const { mount } = mounted();
    expect((await ask(mount, "POST", "lease", "not-a-token", { swarmId: "alpha" })).status).toBe(
      401,
    );
    expect(vi.getTimerCount()).toBe(0);
    expect(swarmFiles()).toEqual([]);
  });

  it("opens one hub for two first requests at the same moment, and close ends it", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const one = createSwarmHub();
    const timers = vi.getTimerCount();
    one.close();
    expect([timers > 0, vi.getTimerCount()]).toEqual([true, 0]);

    const made = mounted();
    const answers = await Promise.all(
      ["alpha", "beta"].map((swarmId) => ask(made.mount, "POST", "swarms", OPERATOR, { swarmId })),
    );
    expect(answers.map(({ status }) => status)).toEqual([201, 201]);
    expect(vi.getTimerCount()).toBe(timers);
    made.close();
    expect(vi.getTimerCount()).toBe(0);
    expect(swarmFiles().filter((name) => /-(?:wal|shm)$/u.test(name))).toEqual([]);
  });

  it("does not open again once it was closed unused", async () => {
    const made = mounted();
    made.close();
    expect(await ask(made.mount, "POST", "swarms", OPERATOR, { swarmId: "alpha" })).toEqual({
      status: 503,
      code: "closing: This server is stopping.",
    });
    expect(swarmFiles()).toEqual([]);
  });

  it("goes on at its start with a swarm that has work left, before anybody asks", async () => {
    let at = Date.now();
    await leaveOpenRun(() => at);
    expect([members("queued"), members("leased")]).toEqual([0, 1]);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    mounted({ now: () => at });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    at += 10 * 60_000; // the worker that held the member had its time to come back, and did not
    vi.advanceTimersByTime(1_000);
    expect([members("queued"), members("leased")], "it is free for another").toEqual([1, 0]);
  });

  it("stays closed at its start when the swarm there has ended, and answers from its file when asked", async () => {
    const hub = createSwarmHub({ databasePath: swarmFile(), ownerId: "server-a" });
    hub.createSwarm("alpha", "swarm-token");
    hub.enqueue({ swarmId: "alpha", nodeId: "n", subtaskId: "a", kind: "check", payload: {} });
    const held = (await hub.lease({ swarmId: "alpha", workerId: "w", waitMs: 0 }))!;
    hub.complete({
      swarmId: "alpha",
      leaseId: held.leaseId,
      fence: held.fence,
      result: { artifact: "A" },
    });
    hub.close();

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const made = mounted();
    expect(vi.getTimerCount()).toBe(0);
    expect((await ask(made.mount, "GET", "swarms/alpha/members", "swarm-token")).status).toBe(200);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    expect(made.hub.results("alpha").map(({ result }) => result?.artifact)).toEqual(["A"]);
  });

  it("tries a file it could not open again for the operator, and only after a while for anybody else", async () => {
    writeFileSync(
      swarmFile(),
      "not a database, and longer than the header of one would be: ".repeat(4),
    );
    const { mount } = mounted();
    rmSync(swarmFile());
    createSwarmHub({ databasePath: swarmFile() }).close();
    const lease = () => ask(mount, "POST", "lease", "not-a-token", { swarmId: "alpha" });
    expect((await lease()).status).toBe(503);
    const later = performance.now() + 5_000;
    const clock = vi.spyOn(performance, "now").mockReturnValue(later);
    expect((await lease()).status).toBe(401);
    clock.mockRestore();

    const other = path.join(directory, "other.swarm.sqlite");
    writeFileSync(other, "not a database, and longer than the header of one would be: ".repeat(4));
    const second = mounted({ databasePath: other });
    rmSync(other);
    expect((await ask(second.mount, "POST", "swarms", OPERATOR, { swarmId: "alpha" })).status).toBe(
      201,
    );
  });

  it("starts beside a file it cannot read, says so once, and leaves the file as it is", async () => {
    writeFileSync(swarmFile(), "not a database, but somebody's file".repeat(200));
    const size = statSync(swarmFile()).size;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const said: string[] = [];
    const { mount } = mounted({}, (line) => said.push(line));
    expect(said).toHaveLength(1);
    for (let time = 0; time < 3; time += 1)
      expect((await ask(mount, "POST", "swarms", OPERATOR, { swarmId: "alpha" })).status).toBe(503);
    expect([vi.getTimerCount(), said.length, statSync(swarmFile()).size]).toEqual([0, 1, size]);
  });
});
