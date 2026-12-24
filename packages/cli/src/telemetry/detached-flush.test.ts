import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireFlushLock,
  appendToTelemetryQueue,
  createTelemetryClient,
  FLUSH_LOCK_STALE_MS,
  loadTelemetryQueue,
  releaseFlushLock,
  resetTelemetryClientForTests,
  runTelemetryFlushChild,
  setTelemetryEnabled,
  spawnDetachedFlush,
  TELEMETRY_FLUSH_ARG,
  TELEMETRY_FLUSH_TOKEN_ENV,
  telemetryCommand,
  telemetryFlushLockPath,
  telemetryQueuePath,
  type QueuedTelemetryEvent,
  type SpawnDetachedFlushOptions,
} from "./index.js";
import {
  MAX_TELEMETRY_QUEUE_BYTES,
  MAX_TELEMETRY_QUEUE_EVENTS,
  MAX_TELEMETRY_QUEUE_FILES,
  removeFromTelemetryQueue,
} from "./queue.js";
import { KNOWN_TOOLS } from "./value-kinds.js";

/** Tools that ship with Omega: a queued event keeps only known names. */
const LONG_TOOL_NAMES = [...KNOWN_TOOLS].sort((a, b) => b.length - a.length).slice(0, 20);

const cleanupDirs: string[] = [];

afterEach(async () => {
  resetTelemetryClientForTests();
  while (cleanupDirs.length > 0) await rm(cleanupDirs.pop()!, { recursive: true, force: true });
});

async function home(extra: Record<string, string> = {}): Promise<NodeJS.ProcessEnv> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "omega-tel-detached-"));
  cleanupDirs.push(dir);
  return {
    PATH: process.env["PATH"],
    HOME: dir,
    OMEGA_HOME: path.join(dir, ".omega"),
    OMEGA_POSTHOG_KEY: "test-fixture-public-project-key",
    ...extra,
  };
}

function event(name: string, ageMs = 1_000): QueuedTelemetryEvent {
  return {
    event: "cli_invoked",
    distinct_id: "00000000-0000-4000-8000-000000000000",
    timestamp: new Date(Date.now() - ageMs).toISOString(),
    properties: { subcommand: name, $process_person_profile: false },
  };
}

/** An event as this version records it, with an id. */
function withId(name: string, ageMs?: number): QueuedTelemetryEvent {
  return { uuid: randomUUID(), ...event(name, ageMs) };
}

const names = (events: readonly QueuedTelemetryEvent[]) =>
  events.map((e) => e.properties["subcommand"]);
const ids = (events: readonly QueuedTelemetryEvent[]) => events.map((e) => e.uuid);

/** An event close to the largest one that may be sent, about 900 bytes. */
function largeEvent(ageMs?: number): QueuedTelemetryEvent {
  const tools = Array.from({ length: 20 }, (_, i) => LONG_TOOL_NAMES[i % LONG_TOOL_NAMES.length]!);
  return {
    ...withId("run", ageMs),
    event: "tui_turn_completed",
    properties: { tool_names: tools, $process_person_profile: false },
  };
}

/** Every file of the queue, whatever its name. */
function queueFiles(env: NodeJS.ProcessEnv): string[] {
  const dir = env["OMEGA_HOME"]!;
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.startsWith("telemetry-queue.json"))
    .map((name) => path.join(dir, name));
}

/** Write a queue file the way an older version does. */
function writeOldFile(file: string, events: readonly unknown[]): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(events));
}

/** A container's main process, or the child of its init. */
const PID_1 = [
  { pid: 1, ppid: 0 },
  { pid: 7, ppid: 1 },
];

/** Record one event and exit as a child of pid 1. Fails when a detached flusher starts instead. */
async function exitUnderPid1(
  env: NodeJS.ProcessEnv,
  name: string,
  fetchImpl?: typeof fetch,
): Promise<void> {
  const client = createTelemetryClient({
    env,
    allowInTest: true,
    processIds: { pid: 7, ppid: 1 },
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
    spawnDetachedFlush: () => Promise.reject(new Error("started a flusher under pid 1")),
  });
  client.capture("cli_invoked", { subcommand: name, exit_code: 0 });
  await client.flushDetached();
  client.dispose();
}

/** Processes that each add `count` events, one write each, all starting at the same moment. */
async function writeTogether(env: NodeJS.ProcessEnv, writers: number, count: number) {
  const script = `
    import { existsSync, writeFileSync } from "node:fs";
    import { appendToTelemetryQueue } from ${JSON.stringify(path.resolve(process.cwd(), "dist/telemetry/index.js"))};
    const [, writer, go] = process.argv;
    writeFileSync(go + writer, "ready");
    while (!existsSync(go)) await new Promise((resolve) => setTimeout(resolve, 1));
    for (let i = 0; i < ${count}; i += 1) {
      appendToTelemetryQueue([{
        uuid: crypto.randomUUID(), event: "cli_invoked", distinct_id: crypto.randomUUID(),
        timestamp: new Date().toISOString(), properties: { subcommand: "run" },
      }], process.env);
    }
  `;
  const go = path.join(env["HOME"]!, "go");
  const ended = Array.from({ length: writers }, (_, writer) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script, String(writer), go],
      { env, stdio: ["ignore", "ignore", "inherit"] },
    );
    return new Promise<number | null>((resolve) => child.on("close", resolve));
  });
  const ready = () => Array.from({ length: writers }, (_, writer) => existsSync(go + writer));
  while (ready().includes(false)) await new Promise((resolve) => setTimeout(resolve, 5));
  writeFileSync(go, "");
  return Promise.all(ended).then((codes) => {
    expect(codes).toEqual(codes.map(() => 0));
  });
}

/** Join the queue in a process that can write only the first bytes of a file, as on a full disk. */
async function joinOnFullDisk(env: NodeJS.ProcessEnv): Promise<void> {
  const script = `
    import { joinTelemetryQueue } from ${JSON.stringify(path.resolve(process.cwd(), "dist/telemetry/queue.js"))};
    joinTelemetryQueue(process.env);
  `;
  const child = spawn(
    "sh",
    ["-c", 'ulimit -f 1; exec "$@"', "sh", process.execPath, "--input-type=module", "-e", script],
    { env, stdio: ["ignore", "ignore", "inherit"] },
  );
  expect(await new Promise((resolve) => child.on("close", resolve))).toBe(0);
}

interface SpawnCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

/** A spawn that records its call and returns a stand-in child. */
function recordingSpawn(calls: SpawnCall[]): NonNullable<SpawnDetachedFlushOptions["spawnImpl"]> {
  return (command, args, options) => {
    calls.push({ command, args, env: options.env });
    const child = new EventEmitter() as ChildProcess;
    (child as { unref: () => void }).unref = () => undefined;
    return child;
  };
}

const fakeCommand = (args: readonly string[]) => ({
  command: "/node",
  args: ["/omega.mjs", ...args],
});

async function startServer(
  status = 200,
): Promise<{ host: string; batches: QueuedTelemetryEvent[][]; close: () => Promise<void> }> {
  const batches: QueuedTelemetryEvent[][] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      batches.push((JSON.parse(raw) as { batch: QueuedTelemetryEvent[] }).batch);
      res.statusCode = status;
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    host: `http://127.0.0.1:${port}`,
    batches,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

describe("detached telemetry flush", () => {
  it("at exit queues events on disk and starts one detached flusher with the hidden argument and its lock token", async () => {
    const env = await home();
    const calls: SpawnCall[] = [];
    const client = createTelemetryClient({
      env,
      allowInTest: true,
      processIds: { pid: 4242, ppid: 4241 },
      spawnDetachedFlush: (options) =>
        spawnDetachedFlush({
          ...options,
          processCommand: fakeCommand,
          spawnImpl: recordingSpawn(calls),
        }),
    });
    client.capture("cli_invoked", { subcommand: "doctor", exit_code: 0 });
    expect(await client.flushDetached()).toBe(true);
    expect(client.getPendingCount()).toBe(0);
    expect(loadTelemetryQueue(env).map((e) => e.properties["subcommand"])).toEqual(["doctor"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(["/omega.mjs", TELEMETRY_FLUSH_ARG]);
    const token = calls[0]!.env[TELEMETRY_FLUSH_TOKEN_ENV];
    expect(token).toBeTruthy();
    expect(readFileSync(telemetryFlushLockPath(env), "utf8")).toBe(token);
  });

  it("as a container's main process (pid 1 or a child of pid 1) it sends in-process instead of starting a flusher", async () => {
    const server = await startServer();
    try {
      for (const processIds of [
        { pid: 1, ppid: 0 },
        { pid: 7, ppid: 1 },
      ]) {
        const env = await home({ OMEGA_POSTHOG_HOST: server.host });
        appendToTelemetryQueue([event("init")], env);
        let spawns = 0;
        const client = createTelemetryClient({
          env,
          allowInTest: true,
          processIds,
          spawnDetachedFlush: async () => {
            spawns += 1;
            return true;
          },
        });
        client.capture("cli_invoked", { subcommand: "doctor", exit_code: 0 });
        expect(await client.flushDetached()).toBe(false);
        expect(spawns).toBe(0);
        expect(existsSync(telemetryQueuePath(env))).toBe(false);
        expect(queueFiles(env)).toEqual([]);
      }
      expect(server.batches).toHaveLength(2);
      for (const batch of server.batches)
        expect(batch.map((e) => e.properties["subcommand"]).sort()).toEqual(["doctor", "init"]);
    } finally {
      await server.close();
    }
  });

  it("starts no flusher and writes no queue when telemetry is off, by env or by `omega telemetry off`", async () => {
    const byEnv = await home({ OMEGA_TELEMETRY: "0" });
    const byCommand = await home();
    setTelemetryEnabled(false, byCommand);
    const noKey = await home({ OMEGA_POSTHOG_KEY: "" });
    for (const env of [byEnv, byCommand, noKey]) {
      let spawns = 0;
      const client = createTelemetryClient({
        env,
        allowInTest: true,
        spawnDetachedFlush: async () => {
          spawns += 1;
          return true;
        },
      });
      client.capture("cli_invoked", { subcommand: "doctor", exit_code: 0 });
      client.captureCrash("cli_crash", new Error("boom"));
      expect(await client.flushDetached()).toBe(false);
      expect(spawns).toBe(0);
      expect(existsSync(telemetryQueuePath(env))).toBe(false);
      expect(queueFiles(env)).toEqual([]);
    }
  });

  it("starts nothing when the queue is empty, inside a flusher, or while another flusher holds the lock", async () => {
    const env = await home();
    const calls: SpawnCall[] = [];
    const options = { env, processCommand: fakeCommand, spawnImpl: recordingSpawn(calls) };
    expect(await spawnDetachedFlush(options)).toBe(false); // no queue file

    appendToTelemetryQueue([event("run")], env);
    expect(
      await spawnDetachedFlush({ ...options, env: { ...env, [TELEMETRY_FLUSH_TOKEN_ENV]: "x" } }),
    ).toBe(false);
    expect(await spawnDetachedFlush(options)).toBe(true);
    // A burst of exits while the first flusher runs starts no second one.
    for (let i = 0; i < 5; i += 1) expect(await spawnDetachedFlush(options)).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("releases the lock when the flusher cannot start, so the next exit can try again", async () => {
    const env = await home();
    appendToTelemetryQueue([event("run")], env);
    const failing = await spawnDetachedFlush({
      env,
      processCommand: fakeCommand,
      spawnImpl: () => {
        throw new Error("spawn EAGAIN");
      },
    });
    expect(failing).toBe(false);
    expect(existsSync(telemetryFlushLockPath(env))).toBe(false);
  });

  it("takes over a stale lock, and releases only the lock it owns", async () => {
    const env = await home();
    const first = acquireFlushLock(env)!;
    expect(first).toBeTruthy();
    expect(acquireFlushLock(env)).toBeUndefined();
    // A flusher that was killed leaves its lock behind; past the stale age it is taken over.
    const old = (Date.now() - FLUSH_LOCK_STALE_MS - 1_000) / 1_000;
    utimesSync(telemetryFlushLockPath(env), old, old);
    const second = acquireFlushLock(env)!;
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    // The killed flusher's late release must not free the new owner's lock.
    releaseFlushLock(first, env);
    expect(readFileSync(telemetryFlushLockPath(env), "utf8")).toBe(second);
    releaseFlushLock(second, env);
    expect(existsSync(telemetryFlushLockPath(env))).toBe(false);
  });

  it("the flusher sends the queue, keeps events queued during the send, and releases its lock", async () => {
    const server = await startServer();
    try {
      const env = await home({ OMEGA_POSTHOG_HOST: server.host });
      appendToTelemetryQueue([event("run"), event("serve")], env);
      const token = acquireFlushLock(env)!;
      const fetchImpl: typeof fetch = async (input, init) => {
        // Another command exits while the batch is in flight.
        appendToTelemetryQueue([event("dev", 500)], env);
        return await fetch(input, init);
      };
      const sent = await runTelemetryFlushChild({
        env: { ...env, [TELEMETRY_FLUSH_TOKEN_ENV]: token },
        allowInTest: true,
        fetchImpl,
      });
      // Round one sends a and b; round two sends the event queued meanwhile (and queues one more, sent by round three).
      expect(sent).toBeGreaterThanOrEqual(3);
      expect(server.batches[0]!.map((e) => e.properties["subcommand"])).toEqual(["run", "serve"]);
      expect(server.batches.flat().some((e) => e.properties["subcommand"] === "dev")).toBe(true);
      expect(existsSync(telemetryFlushLockPath(env))).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("the flusher puts the batch back when PostHog fails, and recovers a batch a killed flusher left claimed", async () => {
    const failing = await startServer(503);
    try {
      const env = await home({ OMEGA_POSTHOG_HOST: failing.host });
      appendToTelemetryQueue([event("run")], env);
      expect(await runTelemetryFlushChild({ env, allowInTest: true })).toBe(0);
      expect(loadTelemetryQueue(env).map((e) => e.properties["subcommand"])).toEqual(["run"]);

      // A flusher killed mid-send leaves its claimed file; the next one sends it.
      const orphan = `${telemetryQueuePath(env)}.sending.99999.dead`;
      writeFileSync(orphan, JSON.stringify([event("login")]));
      const ok = await startServer();
      try {
        expect(
          await runTelemetryFlushChild({
            env: { ...env, OMEGA_POSTHOG_HOST: ok.host },
            allowInTest: true,
          }),
        ).toBe(2);
        expect(existsSync(orphan)).toBe(false);
        expect(loadTelemetryQueue(env)).toHaveLength(0);
      } finally {
        await ok.close();
      }
    } finally {
      await failing.close();
    }
  });

  it("tells queued events of one kind and millisecond apart by their uuid", async () => {
    const env = await home();
    const first = { ...event("first"), uuid: "00000000-0000-4000-8000-000000000001" };
    const second = { ...first, uuid: "00000000-0000-4000-8000-000000000002" };
    const queued = () => ids(loadTelemetryQueue(env));

    appendToTelemetryQueue([first], env);
    appendToTelemetryQueue([second], env);
    appendToTelemetryQueue([first], env); // already queued: not added again
    expect(queued()).toEqual([first.uuid, second.uuid]);

    removeFromTelemetryQueue([first], env);
    expect(queued()).toEqual([second.uuid]);
  });

  it("does not delete a file that also holds events that were not delivered", async () => {
    const env = await home();
    const [sent, waiting] = [withId("run"), withId("serve")];
    appendToTelemetryQueue([sent, waiting], env);
    removeFromTelemetryQueue([sent], env);
    expect(names(loadTelemetryQueue(env))).toEqual(["run", "serve"]);
    removeFromTelemetryQueue([sent, waiting], env);
    expect(queueFiles(env)).toEqual([]);
  });

  it("orders events by when they were recorded, not by when they were queued", async () => {
    const env = await home();
    appendToTelemetryQueue([withId("serve", 1_000)], env);
    appendToTelemetryQueue([withId("run", 5_000)], env);
    expect(names(loadTelemetryQueue(env))).toEqual(["run", "serve"]);
  });

  it("keeps every event of commands that end at the same moment", async () => {
    const env = await home();
    await writeTogether(env, 8, 25);
    expect(new Set(ids(loadTelemetryQueue(env))).size).toBe(200);
  }, 30_000);

  it("loses no event to a flusher that sends while commands write", async () => {
    const env = await home();
    const sent: QueuedTelemetryEvent[] = [];
    let sends = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sends += 1;
      if (sends % 2 === 0) return new Response("{}", { status: 503 });
      sent.push(...(JSON.parse(String(init.body)) as { batch: QueuedTelemetryEvent[] }).batch);
      return new Response("{}");
    }) as unknown as typeof fetch;
    let writing = true;
    const written = writeTogether(env, 8, 50).finally(() => (writing = false));
    while (writing) {
      await runTelemetryFlushChild({ env, allowInTest: true, fetchImpl });
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await written;
    expect(sends).toBeGreaterThan(1);
    expect(new Set(ids([...sent, ...loadTelemetryQueue(env)])).size).toBe(400);
  }, 30_000);

  it("the next command sends what a process that died during its send had queued", async () => {
    const server = await startServer();
    try {
      for (const processIds of PID_1) {
        const env = await home({ OMEGA_POSTHOG_HOST: server.host });
        server.batches.length = 0;
        appendToTelemetryQueue([withId("run")], env);
        // An uncaught crash under pid 1: the send starts, and the process ends before any reply.
        const crashing = createTelemetryClient({
          env,
          allowInTest: true,
          processIds,
          fetchImpl: () => new Promise(() => undefined),
        });
        crashing.captureCrash("cli_crash", new Error("placeholder crash"));
        void crashing.flushDetached();
        crashing.dispose();
        // The same for a flusher that is killed.
        void runTelemetryFlushChild({
          env,
          allowInTest: true,
          fetchImpl: () => new Promise(() => undefined),
        });
        await exitUnderPid1(env, "serve");
        expect(server.batches).toHaveLength(1);
        expect(server.batches[0]!.map((e) => e.event).sort()).toEqual([
          "cli_crash",
          "cli_invoked",
          "cli_invoked",
        ]);
        expect(queueFiles(env)).toEqual([]);
      }
    } finally {
      await server.close();
    }
  });

  it("under pid 1 also sends the queue an older version left, renamed for a send or not", async () => {
    const server = await startServer();
    try {
      const env = await home({ OMEGA_POSTHOG_HOST: server.host });
      writeOldFile(telemetryQueuePath(env), [event("run")]);
      writeOldFile(`${telemetryQueuePath(env)}.sending.99999.dead`, [event("serve")]);
      await exitUnderPid1(env, "doctor");
      expect(names(server.batches.flat()).sort()).toEqual(["doctor", "run", "serve"]);
      expect(queueFiles(env)).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("does not wait for the rest of a reply that never ends", async () => {
    let closed = 0;
    const server = createServer((req, res) => {
      req.resume();
      res.on("close", () => (closed += 1));
      res.writeHead(200).write("{");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const env = await home({ OMEGA_POSTHOG_HOST: `http://127.0.0.1:${port}` });
      await exitUnderPid1(env, "doctor");
      await expect.poll(() => closed).toBe(1);
      appendToTelemetryQueue([withId("run")], env);
      expect(await runTelemetryFlushChild({ env, allowInTest: true })).toBe(1);
      await expect.poll(() => closed).toBe(2);
      expect(queueFiles(env)).toEqual([]); // and the events count as delivered
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("under pid 1 sends its events also while a flusher elsewhere holds the lock", async () => {
    const env = await home();
    const token = acquireFlushLock(env)!;
    let sends = 0;
    const fetchImpl = (async () => {
      sends += 1;
      return new Response("{}");
    }) as unknown as typeof fetch;
    await exitUnderPid1(env, "doctor", fetchImpl);
    expect(sends).toBe(1);
    expect(queueFiles(env)).toEqual([]);
    expect(readFileSync(telemetryFlushLockPath(env), "utf8")).toBe(token);
  });

  it("leaves a file alone that another process is still writing", async () => {
    const env = await home();
    appendToTelemetryQueue([withId("run")], env);
    const unfinished = `${telemetryQueuePath(env)}.tmp.4242.${randomUUID()}`;
    writeFileSync(unfinished, "[{");
    const fetchImpl = (async () => new Response("{}")) as unknown as typeof fetch;
    expect(await runTelemetryFlushChild({ env, allowInTest: true, fetchImpl })).toBe(1);
    expect(queueFiles(env)).toEqual([unfinished]);
  });

  it("does not take the file of a command that was killed before it finished writing it", async () => {
    const env = await home();
    const script = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const rename = fs.renameSync;
      fs.renameSync = (from, to) =>
        from.includes(".tmp.") ? process.kill(process.pid, "SIGKILL") : rename(from, to);
      syncBuiltinESMExports();
      const { appendToTelemetryQueue } = await import(${JSON.stringify(path.resolve(process.cwd(), "dist/telemetry/queue.js"))});
      appendToTelemetryQueue([${JSON.stringify(withId("run"))}], process.env);
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env,
      stdio: ["ignore", "ignore", "inherit"],
    });
    expect(await new Promise((resolve) => child.on("close", resolve))).not.toBe(0);
    expect(queueFiles(env)).toHaveLength(1);
    expect(loadTelemetryQueue(env)).toEqual([]);
  });

  it("keeps different events without an id that share a kind and a millisecond", async () => {
    // 1.9.0 stores no ids, and two of its commands can end in one millisecond.
    const env = await home();
    const old = ["models", "doctor", "serve"].map((name) => ({
      ...event(name),
      timestamp: event("").timestamp.replace(/\d{3}Z$/u, "500Z"),
    }));
    const [first, second, third] = old;
    writeOldFile(telemetryQueuePath(env), [first]);
    writeOldFile(`${telemetryQueuePath(env)}.sending.99999.dead`, [second, third, third]);
    const batches: QueuedTelemetryEvent[][] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      batches.push((JSON.parse(String(init.body)) as { batch: QueuedTelemetryEvent[] }).batch);
      return new Response("{}", { status: batches.length === 1 ? 503 : 200 });
    }) as unknown as typeof fetch;
    for (let i = 0; i < 2; i += 1)
      await runTelemetryFlushChild({ env, allowInTest: true, fetchImpl });
    expect(batches).toHaveLength(2);
    for (const batch of batches)
      expect(names(batch).sort()).toEqual(["doctor", "models", "serve", "serve"]);
    expect(queueFiles(env)).toEqual([]);
  });

  it("keeps events whose id is damaged and sends them without it, so PostHog accepts the batch", async () => {
    const at = Date.now();
    const good = randomUUID();
    const damaged = [good, good.toUpperCase(), "x", "x", "", `${good}0`, null, 7, { id: good }];
    const old = damaged.map((uuid, i) => ({
      ...event("run"),
      properties: { subcommand: "run", duration_ms: i },
      uuid,
    }));
    for (const processIds of [undefined, ...PID_1]) {
      const env = await home();
      writeOldFile(telemetryQueuePath(env), old);
      expect(loadTelemetryQueue(env, at)).toHaveLength(old.length);
      const received: QueuedTelemetryEvent[] = [];
      const fetchImpl = (async (_url: string, init: RequestInit) => {
        received.push(
          ...(JSON.parse(String(init.body)) as { batch: QueuedTelemetryEvent[] }).batch,
        );
        return new Response("{}");
      }) as unknown as typeof fetch;
      if (processIds === undefined)
        await runTelemetryFlushChild({ env, allowInTest: true, fetchImpl });
      else
        await createTelemetryClient({
          env,
          allowInTest: true,
          processIds,
          fetchImpl,
        }).flushDetached();
      expect(received.map((e) => e.properties["duration_ms"])).toEqual(old.map((_, i) => i));
      expect(received.map((e) => ("uuid" in e ? e.uuid : "none"))).toEqual([
        good,
        good.toUpperCase(),
        ...damaged.slice(2).map(() => "none"),
      ]);
      expect(queueFiles(env)).toEqual([]);
    }
  });

  it("stays within its limits when nothing can be sent, dropping the oldest events", async () => {
    const env = await home();
    const offline = (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch;
    const bytes = () => queueFiles(env).reduce((sum, file) => sum + statSync(file).size, 0);
    for (let i = 0; i < 60; i += 1) {
      await exitUnderPid1(env, i % 2 === 0 ? "models" : "doctor", offline);
      expect(queueFiles(env).length).toBeLessThanOrEqual(MAX_TELEMETRY_QUEUE_FILES);
      expect(loadTelemetryQueue(env)).toHaveLength(i + 1);
    }
    const many = Array.from({ length: MAX_TELEMETRY_QUEUE_EVENTS }, (_, i) =>
      withId("run", 60_000 - i),
    );
    appendToTelemetryQueue(many, env);
    await exitUnderPid1(env, "doctor", offline);
    const kept = loadTelemetryQueue(env);
    expect(kept.length).toBeLessThanOrEqual(MAX_TELEMETRY_QUEUE_EVENTS);
    expect(ids(kept)).not.toContain(many[0]!.uuid);
    expect(names(kept).at(-1)).toBe("doctor");
    for (let i = 0; i < 5; i += 1) {
      const large = Array.from({ length: 150 }, () => largeEvent());
      expect(JSON.stringify(large).length).toBeGreaterThan(MAX_TELEMETRY_QUEUE_BYTES / 3);
      appendToTelemetryQueue(large, env);
      await exitUnderPid1(env, "models", offline);
      expect(bytes()).toBeLessThanOrEqual(MAX_TELEMETRY_QUEUE_BYTES);
    }
    expect(existsSync(telemetryFlushLockPath(env))).toBe(false);
  });

  it("a flusher that cannot send joins the queue into one file for the owner only", async () => {
    const env = await home({ OMEGA_POSTHOG_HOST: "http://127.0.0.1:9" });
    for (const name of ["run", "serve", "dev"]) appendToTelemetryQueue([withId(name)], env);
    expect(queueFiles(env)).toHaveLength(3);
    expect(await runTelemetryFlushChild({ env, allowInTest: true })).toBe(0);
    expect(queueFiles(env)).toHaveLength(1);
    if (process.platform !== "win32")
      expect(statSync(queueFiles(env)[0]!).mode & 0o777).toBe(0o600);
    expect(names(loadTelemetryQueue(env))).toEqual(["run", "serve", "dev"]);
  });

  it.skipIf(process.platform === "win32")(
    "loses no event when the disk is full while the queue is joined",
    async () => {
      const env = await home();
      for (let i = 0; i < 2; i += 1) appendToTelemetryQueue([largeEvent(), largeEvent()], env);
      const [before, waiting] = [queueFiles(env), ids(loadTelemetryQueue(env))];
      expect(waiting).toHaveLength(4);
      await joinOnFullDisk(env);
      expect(queueFiles(env)).toEqual(before); // and leaves no unfinished file behind
      expect(ids(loadTelemetryQueue(env))).toEqual(waiting);
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a flusher that cannot delete what it sent does not send it again and again",
    async () => {
      const env = await home();
      appendToTelemetryQueue([withId("run")], env);
      let sends = 0;
      const fetchImpl = (async () => {
        sends += 1;
        return new Response("{}");
      }) as unknown as typeof fetch;
      chmodSync(env["OMEGA_HOME"]!, 0o500);
      await runTelemetryFlushChild({ env, allowInTest: true, fetchImpl });
      chmodSync(env["OMEGA_HOME"]!, 0o700);
      expect(sends).toBe(1);
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "does not delete a queue file it may not read",
    async () => {
      const env = await home();
      appendToTelemetryQueue([withId("run")], env);
      const [file] = queueFiles(env);
      chmodSync(file!, 0);
      const fetchImpl = (async () => new Response("{}")) as unknown as typeof fetch;
      await runTelemetryFlushChild({ env, allowInTest: true, fetchImpl });
      chmodSync(file!, 0o600);
      expect(names(loadTelemetryQueue(env))).toEqual(["run"]);
    },
  );

  it("rewrites what an older version queued without the texts it kept, also when nothing can be sent", async () => {
    const old = { ...event("run"), properties: { subcommand: "run", prompt: "older text" } };
    const onDisk = (env: NodeJS.ProcessEnv) =>
      queueFiles(env).map((file) => readFileSync(file, "utf8"));
    const offline = (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch;
    const steps: Readonly<Record<string, (env: NodeJS.ProcessEnv) => Promise<unknown>>> = {
      "an event is added": async (env) => appendToTelemetryQueue([withId("serve")], env),
      "a flusher fails": (env) =>
        runTelemetryFlushChild({ env, allowInTest: true, fetchImpl: offline }),
      "a send under pid 1 fails": (env) => exitUnderPid1(env, "serve", offline),
    };
    for (const [step, run] of Object.entries(steps)) {
      const env = await home();
      writeOldFile(telemetryQueuePath(env), [old]);
      await run(env);
      expect(onDisk(env).join("\n"), step).not.toContain("older text");
      expect(names(loadTelemetryQueue(env)), step).toContain("run");
    }
    // A file that a killed flusher of an older version had renamed.
    const env = await home();
    writeOldFile(`${telemetryQueuePath(env)}.sending.99999.dead`, [old]);
    await steps["a flusher fails"]!(env);
    expect(onDisk(env).join("\n")).not.toContain("older text");
    expect(names(loadTelemetryQueue(env))).toEqual(["run"]);
  });

  it("takes over a lock from the future, left before the clock was set back", async () => {
    const env = await home();
    const killed = acquireFlushLock(env)!;
    const later = Date.now() / 1_000 + 3_600;
    utimesSync(telemetryFlushLockPath(env), later, later);
    const token = acquireFlushLock(env);
    expect(token).toBeTruthy();
    expect(token).not.toBe(killed);
  });

  it("sends an event again under the same uuid when PostHog stored the batch but its reply was lost", async () => {
    const env = await home({ OMEGA_POSTHOG_HOST: "http://127.0.0.1:9" });
    const at = Date.now();
    const client = createTelemetryClient({
      env,
      allowInTest: true,
      now: () => at, // the same millisecond for every event
      processIds: { pid: 4242, ppid: 4241 },
      spawnDetachedFlush: async () => false,
    });
    client.capture("cli_invoked", { subcommand: "doctor", exit_code: 0 });
    client.capture("cli_invoked", { subcommand: "models", exit_code: 0 });
    client.captureCrash("cli_crash", new Error("placeholder crash"));
    await client.flushDetached();
    client.dispose();

    const received: QueuedTelemetryEvent[][] = [];
    const lostReply = (async (_url: string, init: RequestInit) => {
      received.push((JSON.parse(String(init.body)) as { batch: QueuedTelemetryEvent[] }).batch);
      if (received.length === 1) throw new DOMException("This operation was aborted", "AbortError");
      return new Response("{}");
    }) as unknown as typeof fetch;
    expect(await runTelemetryFlushChild({ env, allowInTest: true, fetchImpl: lostReply })).toBe(0);
    expect(await runTelemetryFlushChild({ env, allowInTest: true, fetchImpl: lostReply })).toBe(3);

    const ids = received.map((batch) => batch.map((e) => e.uuid));
    expect(ids[1]).toEqual(ids[0]);
    expect(new Set(ids[0]).size).toBe(3);
    for (const id of ids[0]!) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    }
  });

  it("the flusher sends nothing when telemetry was turned off after the events were queued", async () => {
    const server = await startServer();
    try {
      const env = await home({ OMEGA_POSTHOG_HOST: server.host });
      appendToTelemetryQueue([event("run")], env);
      const token = acquireFlushLock(env)!;
      expect(
        await runTelemetryFlushChild({
          env: { ...env, OMEGA_TELEMETRY: "0", [TELEMETRY_FLUSH_TOKEN_ENV]: token },
          allowInTest: true,
        }),
      ).toBe(0);
      expect(server.batches).toHaveLength(0);
      expect(existsSync(telemetryFlushLockPath(env))).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("`omega telemetry off` also deletes a batch a flusher has claimed and what a killed write left", async () => {
    const env = await home();
    appendToTelemetryQueue([event("run")], env);
    const claimed = `${telemetryQueuePath(env)}.sending.99999.inflight`;
    writeFileSync(claimed, JSON.stringify([event("serve")]));
    writeFileSync(`${telemetryQueuePath(env)}.tmp.99999.dead`, JSON.stringify([event("dev")]));
    expect(
      await telemetryCommand(["off"], { env, allowInTest: true, stdout: { write: () => true } }),
    ).toBe(0);
    expect(existsSync(telemetryQueuePath(env))).toBe(false);
    expect(existsSync(claimed)).toBe(false);
    expect(queueFiles(env)).toEqual([]);
  });

  it("the built bin runs as the flusher with the hidden argument: it sends the queue and prints nothing", async () => {
    const server = await startServer();
    try {
      const env = await home({ OMEGA_POSTHOG_HOST: server.host });
      mkdirSync(env["OMEGA_HOME"]!, { recursive: true });
      appendToTelemetryQueue([event("logout")], env);
      const bin = path.resolve(process.cwd(), "dist/index.js");
      // An async spawn: a sync one would block this process, and with it the loopback server.
      const child = spawn(process.execPath, [bin, TELEMETRY_FLUSH_ARG], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
      expect(status).toBe(0);
      expect(stdout).toBe("");
      expect(server.batches.flat().map((e) => e.properties["subcommand"])).toEqual(["logout"]);
      expect(existsSync(telemetryQueuePath(env))).toBe(false);
      expect(queueFiles(env)).toEqual([]);
    } finally {
      await server.close();
    }
  });
});
