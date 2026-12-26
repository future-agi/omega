import { chmodSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTelemetryClient,
  loadTelemetryQueue,
  type QueuedTelemetryEvent,
  runTelemetryFlushChild,
  type TelemetryClient,
  type TelemetryClientOptions,
} from "./index.js";
import { telemetryCommand } from "./telemetry-command.js";
import { toldHome } from "./told-home.test-helper.js";

/** The disk as the client asks it while a chat is open: how many questions are open, and whether the drive answers. */
const disk = vi.hoisted(() => ({
  open: 0,
  asked: 0,
  isSilent: false,
  held: undefined as Promise<void> | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const watched =
    <A extends unknown[], R>(ask: (...args: A) => Promise<R>, isWrite = false) =>
    async (...args: A): Promise<R> => {
      disk.asked += 1;
      if (disk.isSilent) return new Promise<R>(() => undefined);
      if (isWrite && disk.held !== undefined) await disk.held;
      disk.open += 1;
      return ask(...args).finally(() => (disk.open -= 1));
    };
  return {
    ...real,
    stat: watched(real.stat),
    writeFile: watched(real.writeFile, true),
    rename: watched(real.rename),
    rm: watched(real.rm),
  };
});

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
const queued = () => codes(loadTelemetryQueue(env)).sort();
/** The copies that open chats keep of events which have not arrived. */
const copies = () =>
  readdirSync(path.join(dir, ".omega"))
    .filter((name) => name.startsWith("telemetry-queue.json."))
    .map((name) => path.join(dir, ".omega", name));
const copied = () =>
  copies().flatMap((copy) =>
    codes(JSON.parse(readFileSync(copy, "utf8")) as QueuedTelemetryEvent[]),
  );

/** Lets time pass for the client. The disk is real, so its answers are waited for after each step. */
async function pass(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 1_000) {
    await vi.advanceTimersByTimeAsync(Math.min(left, 1_000));
    do await new Promise((resolve) => setImmediate(resolve));
    while (disk.open > 0);
  }
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "omega-tel-open-"));
  env = {
    PATH: process.env["PATH"],
    HOME: dir,
    OMEGA_HOME: path.join(dir, ".omega"),
    OMEGA_POSTHOG_KEY: "test-fixture-public-project-key",
  };
  toldHome(env);
  sent = [];
  answer = { ms: 0, is: "ok" };
  Object.assign(disk, { asked: 0, isSilent: false, held: undefined });
});
afterEach(() => {
  for (const client of clients.splice(0)) client.dispose();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe("usage events of an open chat", () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
  });

  it("arrive over a line that needs a second for its answer, once, and leave nothing on disk", async () => {
    answer = { ms: 1_000, is: "ok" };
    const client = chat();
    say(client, 1);
    await pass(RUN + 500);
    expect(copied()).toEqual([1]); // until the answer is here
    await pass(4 * RUN);
    expect(batches()).toEqual([[1]]);
    expect(copies()).toEqual([]);
    expect(queued()).toEqual([]);
  });

  it("are tried again at the next run of the timer after a failed send, each under the same id", async () => {
    answer = { ms: 10, is: "refused" };
    const client = chat();
    say(client, 1);
    await pass(RUN + 1_000);
    expect(copied()).toEqual([1]);
    answer = { ms: 10, is: "ok" };
    say(client, 2);
    await pass(RUN);
    expect(batches()).toEqual([[1], [1, 2]]);
    expect(ids(sent[1]!.events)[0]).toBe(ids(sent[0]!.events)[0]);
    expect(copies()).toEqual([]);
  });

  it("wait longer after each further failure, 16 runs at most, and go out at every run again once one arrived", async () => {
    answer = { ms: 10, is: "refused" };
    const client = chat();
    const start = Date.now();
    say(client, 1);
    await pass(64 * RUN + 1_000);
    const runs = sent.map(({ at }) => Math.floor((at - start) / RUN));
    expect(runs).toEqual([1, 2, 4, 8, 16, 32, 48, 64]);
    // A full batch goes out at once on a good line only.
    for (let code = 0; code < 25; code += 1) say(client, code);
    await pass(RUN);
    expect(sent).toHaveLength(runs.length);
    answer = { ms: 10, is: "ok" };
    await pass(16 * RUN);
    expect(copies()).toEqual([]);
    const before = sent.length;
    say(client, 99);
    await pass(RUN);
    expect(batches().slice(before)).toEqual([[99]]);
  });

  it("that arrived although the answer was lost go out again under the same id, so they count once", async () => {
    answer = { ms: 0, is: "lost" };
    const client = chat();
    say(client, 1);
    await pass(RUN + 6_000);
    answer = { ms: 10, is: "ok" };
    await pass(2 * RUN);
    expect(batches()).toEqual([[1], [1]]);
    expect(ids(sent[1]!.events)).toEqual(ids(sent[0]!.events));
    expect(sent[0]!.events[0]!.uuid).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it("are on disk within one run of the timer, in one private file, so the next command sends what a killed chat left", async () => {
    answer = { ms: 10, is: "refused" };
    const client = chat();
    let most = 0;
    for (let code = 0; code < 90; code += 1) {
      say(client, code);
      most = Math.max(most, client.getPendingCount());
      await pass(20_000);
      expect(copies().length).toBeLessThanOrEqual(1);
    }
    expect(most).toBeLessThanOrEqual(2);
    expect(copied()).toHaveLength(90 - client.getPendingCount());
    if (process.platform !== "win32") expect(statSync(copies()[0]!).mode & 0o777).toBe(0o600);
    client.dispose(); // killed: nothing else of it runs
    const saved = copied();
    answer = { ms: 0, is: "ok" };
    sent = [];
    const later = runTelemetryFlushChild({ env, allowInTest: true, fetchImpl: posthog });
    await pass(1_000);
    expect(await later).toBe(saved.length);
    expect(batches()).toEqual([saved]);
    expect(copies()).toEqual([]);
  });

  it("are left to another command that has taken their copy to send it", async () => {
    answer = { ms: 10, is: "refused" };
    const client = chat();
    say(client, 1);
    await pass(RUN + 1_000);
    answer = { ms: 0, is: "ok" };
    sent = [];
    const other = runTelemetryFlushChild({ env, allowInTest: true, fetchImpl: posthog });
    await pass(1_000);
    expect(await other).toBe(1);
    say(client, 2);
    await pass(2 * RUN);
    expect(batches()).toEqual([[1], [2]]);
  });

  it("are neither sent nor kept once usage data is turned off, also in the middle of a send", async () => {
    answer = { ms: 1_000, is: "refused" };
    const client = chat();
    say(client, 1);
    await pass(RUN + 500);
    expect(batches()).toEqual([[1]]);
    await telemetryCommand(["off"], { env, allowInTest: true, stdout: { write: () => true } });
    say(client, 2);
    await pass(20 * RUN);
    expect(batches()).toEqual([[1]]);
    expect([copies(), queued(), client.getPendingCount()]).toEqual([[], [], 0]);
    await client.flushDetached();
    expect([copies(), queued()]).toEqual([[], []]);
  });

  it.each([
    ["before a send", RUN - 1_000],
    ["in the middle of a send that fails", RUN + 500],
  ])("are not kept when the settings file turns usage data off %s", async (_when, at) => {
    answer = { ms: 1_000, is: "refused" };
    const client = chat();
    say(client, 1);
    say(client, 2); // from here on the client has the settings in memory
    await pass(at);
    const before = sent.length;
    writeFileSync(path.join(dir, ".omega", "config.json"), JSON.stringify({ telemetry: false }));
    await pass(3 * RUN);
    expect(sent).toHaveLength(before);
    expect([copies(), queued(), client.getPendingCount()]).toEqual([[], [], 0]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "go out from memory when Omega's home cannot be written to",
    async () => {
      const client = chat();
      say(client, 1);
      const home = path.join(dir, ".omega");
      chmodSync(home, 0o500);
      try {
        await pass(RUN + 1_000);
        expect(batches()).toEqual([[1]]);
      } finally {
        chmodSync(home, 0o700);
      }
    },
  );

  it("cost the chat nothing while the drive does not answer: one open question, no other look at the disk", async () => {
    const client = chat();
    say(client, 1);
    say(client, 2);
    disk.isSilent = true;
    const settings = vi.spyOn(JSON, "parse"); // every look at the settings reads JSON
    for (let code = 3; code < 60; code += 1) {
      await pass(10_000);
      say(client, code);
    }
    expect(disk.asked).toBe(1);
    expect(settings).not.toHaveBeenCalled();
    settings.mockRestore();
    expect(sent).toEqual([]);
  });

  // No timer runs while these two wait for `flushDetached`: a wait for the answer would never end.
  it("in the middle of a send are handed over at the exit, which does not wait for the answer", async () => {
    answer = { ms: 4_000, is: "ok" };
    const client = chat();
    say(client, 1);
    await pass(RUN + 1_000);
    say(client, 2);
    expect(await client.flushDetached()).toBe(true);
    expect(batches()).toEqual([[1]]);
    expect(queued()).toEqual([1, 2]);
    expect(copies()).toEqual([]);
  });

  it("leave no copy behind when the exit comes while one is being written", async () => {
    answer = { ms: 4_000, is: "ok" };
    const client = chat();
    say(client, 1);
    let goOn = (): void => undefined;
    disk.held = new Promise((resolve) => (goOn = resolve));
    await pass(RUN + 1_000);
    expect(copies()).toEqual([]);
    expect(await client.flushDetached()).toBe(true);
    const asked = disk.asked;
    goOn();
    await pass(1_000);
    expect(disk.asked).toBeGreaterThan(asked); // it was written after the exit
    expect(copies()).toEqual([]);
    expect(queued()).toEqual([1]);
  });

  it("are on disk at once when an uncaught error ends the chat in the middle of a send, and each counts once", async () => {
    answer = { ms: 4_000, is: "ok" };
    const client = chat();
    say(client, 1);
    await pass(RUN + 1_000);
    say(client, 2);
    say(client, 3);
    client.captureCrash("cli_crash", new Error("placeholder"), { subcommand: "chat" });
    void client.flushDetached(); // the process ends here: nothing after this call would run
    const saved = loadTelemetryQueue(env);
    expect(saved.map(({ event, properties }) => properties["exit_code"] ?? event)).toEqual(
      expect.arrayContaining([1, 2, 3, "cli_crash"]),
    );
    expect(new Set(ids(saved)).size).toBe(4);
    expect(saved).toHaveLength(4);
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
