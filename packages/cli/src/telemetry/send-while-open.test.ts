import { existsSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireFlushLock,
  createTelemetryClient,
  loadTelemetryQueue,
  type QueuedTelemetryEvent,
  releaseFlushLock,
  runTelemetryFlushChild,
  type TelemetryClient,
  type TelemetryClientOptions,
  telemetryFlushLockPath,
} from "./index.js";
import { telemetryCommand } from "./telemetry-command.js";

/** One run of the client's timer. */
const RUN = 30_000;
const clients: TelemetryClient[] = [];
let dir: string;
let env: NodeJS.ProcessEnv;
let sent: { readonly at: number; readonly events: readonly QueuedTelemetryEvent[] }[];
/** How the stand-in for PostHog answers. `lost`: it keeps the batch, but its answer never arrives. */
let answer: { readonly ms: number; readonly is: "ok" | "refused" | "lost" };

const posthog: typeof fetch = (_url, init) => {
  const { batch } = JSON.parse(String(init?.body)) as { batch: QueuedTelemetryEvent[] };
  sent.push({ at: Date.now(), events: batch });
  const { ms, is } = answer;
  return new Promise<Response>((resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    if (is === "lost") return;
    setTimeout(() => resolve(new Response("{}", { status: is === "ok" ? 200 : 503 })), ms);
  });
};

function chat(options: TelemetryClientOptions = {}): TelemetryClient {
  const client = createTelemetryClient({
    env,
    allowInTest: true,
    fetchImpl: posthog,
    processIds: { pid: 4242, ppid: 4241 },
    spawnDetachedFlush: async () => true,
    ...options,
  });
  clients.push(client);
  return client;
}
const say = (client: TelemetryClient, exitCode: number): void =>
  client.capture("cli_invoked", { subcommand: "chat", exit_code: exitCode });
const codes = (events: readonly QueuedTelemetryEvent[]) =>
  events.map((event) => event.properties["exit_code"]);
const ids = (events: readonly QueuedTelemetryEvent[]) => events.map((event) => event.uuid);
const batches = () => sent.map(({ events }) => codes(events));
const onDisk = () => codes(loadTelemetryQueue(env)).sort();

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "omega-tel-open-"));
  env = {
    PATH: process.env["PATH"],
    HOME: dir,
    OMEGA_HOME: path.join(dir, ".omega"),
    OMEGA_POSTHOG_KEY: "test-fixture-public-project-key",
  };
  sent = [];
  answer = { ms: 0, is: "ok" };
});
afterEach(async () => {
  for (const client of clients.splice(0)) client.dispose();
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe("usage events of an open chat", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("arrive over a line that needs a second for its answer, once, and leave nothing on disk", async () => {
    answer = { ms: 1_000, is: "ok" };
    const client = chat();
    say(client, 1);
    await vi.advanceTimersByTimeAsync(RUN + 1_500);
    expect(batches()).toEqual([[1]]);
    await vi.advanceTimersByTimeAsync(3 * RUN);
    expect(batches()).toEqual([[1]]);
    expect(loadTelemetryQueue(env)).toEqual([]);
    expect(existsSync(telemetryFlushLockPath(env))).toBe(false);
  });

  it("are tried again at the next run of the timer after a failed send, each under the same id", async () => {
    answer = { ms: 10, is: "refused" };
    const client = chat();
    say(client, 1);
    await vi.advanceTimersByTimeAsync(RUN + 100);
    expect(onDisk()).toEqual([1]);
    answer = { ms: 10, is: "ok" };
    say(client, 2);
    await vi.advanceTimersByTimeAsync(RUN);
    expect(batches()).toEqual([[1], [1, 2]]);
    expect(ids(sent[1]!.events)).toContain(ids(sent[0]!.events)[0]);
    expect(loadTelemetryQueue(env)).toEqual([]);
  });

  it("wait longer after each further failure, 16 runs at most, and go out at every run again once one arrived", async () => {
    answer = { ms: 10, is: "refused" };
    const client = chat();
    const start = Date.now();
    say(client, 1);
    await vi.advanceTimersByTimeAsync(64 * RUN + 100);
    const runs = sent.map(({ at }) => (at - start) / RUN);
    expect(runs).toEqual([1, 2, 4, 8, 16, 32, 48, 64]);
    // A full batch goes out at once on a good line only.
    for (let code = 0; code < 25; code += 1) say(client, code);
    await vi.advanceTimersByTimeAsync(RUN);
    expect(sent).toHaveLength(runs.length);
    answer = { ms: 10, is: "ok" };
    await vi.advanceTimersByTimeAsync(16 * RUN);
    expect(loadTelemetryQueue(env)).toEqual([]);
    const before = sent.length;
    say(client, 99);
    await vi.advanceTimersByTimeAsync(RUN);
    expect(batches().slice(before)).toEqual([[99]]);
  });

  it("that arrived although the answer was lost go out again under the same id, so they count once", async () => {
    answer = { ms: 0, is: "lost" };
    const client = chat();
    say(client, 1);
    await vi.advanceTimersByTimeAsync(RUN + 5_100);
    answer = { ms: 10, is: "ok" };
    await vi.advanceTimersByTimeAsync(2 * RUN);
    expect(batches()).toEqual([[1], [1]]);
    expect(ids(sent[1]!.events)).toEqual(ids(sent[0]!.events));
    expect(sent[0]!.events[0]!.uuid).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it("are sent by one process at a time", async () => {
    const earlier = chat();
    say(earlier, 1);
    await earlier.flushDetached();
    earlier.dispose(); // that chat has ended, and its events wait on disk
    const token = acquireFlushLock(env, Date.now()); // another process has begun to send them
    const client = chat();
    say(client, 2);
    await vi.advanceTimersByTimeAsync(RUN + 100);
    expect(batches()).toEqual([]);
    expect(onDisk()).toEqual([1, 2]);
    releaseFlushLock(token!, env);
    await vi.advanceTimersByTimeAsync(RUN);
    expect(batches()).toEqual([[1, 2]]);
  });

  it("are on disk within one run of the timer, also while sends fail, so a chat that is killed loses few", async () => {
    answer = { ms: 10, is: "refused" };
    const client = chat();
    let most = 0;
    for (let code = 0; code < 180; code += 1) {
      say(client, code);
      most = Math.max(most, client.getPendingCount());
      await vi.advanceTimersByTimeAsync(20_000);
    }
    expect(most).toBeLessThanOrEqual(2);
    expect(onDisk()).toHaveLength(180 - client.getPendingCount());
  });

  it("are neither sent nor kept once usage data is turned off, also in the middle of a send", async () => {
    answer = { ms: 1_000, is: "refused" };
    const client = chat();
    say(client, 1);
    await vi.advanceTimersByTimeAsync(RUN + 100);
    expect(batches()).toEqual([[1]]);
    await telemetryCommand(["off"], { env, allowInTest: true, stdout: { write: () => true } });
    say(client, 2);
    await vi.advanceTimersByTimeAsync(20 * RUN);
    expect(batches()).toEqual([[1]]);
    expect(onDisk()).toEqual([]);
    expect(client.getPendingCount()).toBe(0);
  });

  it("that wait in memory are not written to disk when the settings file turned usage data off meanwhile", async () => {
    const client = chat();
    say(client, 1);
    say(client, 2); // from here on the client has the settings in memory
    await writeFile(path.join(dir, ".omega", "config.json"), JSON.stringify({ telemetry: false }));
    await vi.advanceTimersByTimeAsync(2 * RUN);
    expect(batches()).toEqual([]);
    expect(onDisk()).toEqual([]);
    expect(client.getPendingCount()).toBe(0);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "go out from memory when Omega's home cannot be written to",
    async () => {
      const client = chat();
      say(client, 1);
      const home = path.join(dir, ".omega");
      await chmod(home, 0o500);
      try {
        await vi.advanceTimersByTimeAsync(RUN + 100);
        expect(batches()).toEqual([[1]]);
      } finally {
        await chmod(home, 0o700);
      }
    },
  );

  // No timer runs while these two wait for `flushDetached`: a wait for the answer would never end.
  it("in the middle of a send are handed over at the exit, which does not wait for the answer", async () => {
    answer = { ms: 4_000, is: "ok" };
    const client = chat();
    say(client, 1);
    await vi.advanceTimersByTimeAsync(RUN + 100);
    say(client, 2);
    expect(await client.flushDetached()).toBe(true);
    expect(batches()).toEqual([[1]]);
    expect(onDisk()).toEqual([1, 2]);
    expect(existsSync(telemetryFlushLockPath(env))).toBe(false);
  });

  it("are on disk at once when an uncaught error ends the chat in the middle of a send, and each counts once", async () => {
    answer = { ms: 4_000, is: "ok" };
    const client = chat();
    say(client, 1);
    await vi.advanceTimersByTimeAsync(RUN + 100);
    say(client, 2);
    say(client, 3);
    client.captureCrash("cli_crash", new Error("placeholder"), { subcommand: "chat" });
    const handOver = client.flushDetached(); // the process ends here: nothing after this call would run
    const saved = loadTelemetryQueue(env);
    expect(codes(saved)).toEqual(expect.arrayContaining([2, 3]));
    expect(saved.filter(({ event }) => event === "cli_crash")).toHaveLength(1);
    await handOver;
    client.dispose();
    answer = { ms: 0, is: "ok" };
    sent = [];
    const later = runTelemetryFlushChild({ env, allowInTest: true, fetchImpl: posthog });
    await vi.advanceTimersByTimeAsync(100);
    expect(await later).toBe(4);
    expect(new Set(sent.flatMap(({ events }) => ids(events))).size).toBe(4);
  });
});

/** A full batch goes out at once; the server then answers with `reply`, or never. */
async function fullBatchTo(
  reply: ((response: ServerResponse) => void) | undefined,
  then: (client: TelemetryClient) => Promise<void>,
): Promise<void> {
  let requests = 0;
  let closed = 0;
  const server = createServer((request, response) => {
    requests += 1;
    request.resume();
    request.socket.on("close", () => {
      closed += 1;
    });
    reply?.(response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  env["OMEGA_POSTHOG_HOST"] = `http://127.0.0.1:${port}`;
  try {
    const client = chat({ fetchImpl: globalThis.fetch });
    for (let code = 0; code < 20; code += 1) say(client, code);
    await vi.waitFor(() => expect(requests).toBe(1));
    await then(client);
    await vi.waitFor(() => expect(closed).toBe(1));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

it("a server that never answers does not hold the exit, and its socket is closed", async () => {
  await fullBatchTo(undefined, async (client) => {
    const start = performance.now();
    expect(await client.flushDetached()).toBe(true);
    expect(performance.now() - start).toBeLessThan(500);
    expect(loadTelemetryQueue(env)).toHaveLength(20);
  });
});

it("a reply whose body does not end does not hold the exit either", async () => {
  await fullBatchTo(
    (response) => response.writeHead(200).write("{"),
    async (client) => {
      expect(client.getPendingCount()).toBe(0); // on its way, and nobody ends the client here
    },
  );
});
