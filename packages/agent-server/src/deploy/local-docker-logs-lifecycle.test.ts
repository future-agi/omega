import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { spawnDocker, type DockerCallOptions, type DockerResult, type DockerRunner } from "./docker-runner.js";
import { localDockerLogs, localDockerStatus, type LocalLogEvent } from "./local-docker-ops.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, LOCAL_RECORD_SCHEMA, localNames, writeLocalRecord } from "./local-record.js";

vi.mock("node:child_process", async (importActual) => ({
  ...await importActual<typeof import("node:child_process")>(), spawn: vi.fn()
}));

// The tests-only commit remains type-compatible with the runner before signal support.
type CancellableOptions = DockerCallOptions & { readonly signal?: AbortSignal };
const NAME = "logs-lifecycle-fixture", PREFIX = DEFAULT_RESOURCE_PREFIX;
const NAMES = localNames(PREFIX, NAME), ID = "a".repeat(64);
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const STARTED = "2026-01-02T03:00:00.000Z", NOW = Date.parse("2026-01-02T04:00:00.000Z");
let root: string;
const input = () => ({ projectRoot: root, name: NAME });
function identity(): DockerResult {
  return { ...OK, stdout: JSON.stringify({ id: ID, labels: {
    [LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex"),
    [LABELS.name]: NAME, [LABELS.prefix]: PREFIX
  } }) };
}
function childProcess() {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(() => true) });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  return child;
}
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-logs-lifecycle-"));
  writeLocalRecord(root, { schema: LOCAL_RECORD_SCHEMA, name: NAME, prefix: PREFIX, port: 43123,
    volume: NAMES.volume, studio: false, current: 1, revisions: [{ revision: 1, image: NAMES.image(1),
      container: NAMES.container(1), createdAt: STARTED, status: "live", bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64) }] });
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

it("closing a followed log stream stops its docker process", async () => {
  for (const mode of ["return", "break", "consumer abort", "pending return"] as const) {
    const child = childProcess();
    let started!: () => void, run!: Promise<DockerResult>, signal: AbortSignal | undefined;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const docker: DockerRunner = (args, options) => {
      if (args[0] !== "logs") return Promise.resolve(identity());
      signal = (options as CancellableOptions | undefined)?.signal;
      run = spawnDocker("fixture-docker")(args, options);
      started();
      return run;
    };
    const events = localDockerLogs({ ...input(), docker, follow: true });
    const iterator = events[Symbol.asyncIterator]();
    const consuming = mode === "break" || mode === "consumer abort" ? (async () => {
      for await (const _event of events) {
        if (mode === "consumer abort") throw new Error("consumer stopped");
        break;
      }
    })() : undefined;
    const first = consuming === undefined ? iterator.next() : undefined;
    await ready;
    try {
      if (mode === "pending return") {
        const closing = iterator.return!(undefined);
        // No close event is emitted: cancellation must settle even if the child is silent.
        expect(child.kill).toHaveBeenCalledWith("SIGTERM");
        expect((await closing).done).toBe(true);
        expect((await first!).done).toBe(true);
      } else {
        child.stdout.emit("data", Buffer.from("first\n"));
        if (first !== undefined) {
          expect(await first).toEqual({ done: false, value: { kind: "line", stream: "stdout", line: "first" } });
          expect((await iterator.return!(undefined)).done).toBe(true);
        } else if (mode === "consumer abort") {
          await expect(consuming).rejects.toThrow("consumer stopped");
        } else await consuming;
        expect(child.kill).toHaveBeenCalledWith("SIGTERM");
      }
      expect(signal?.aborted).toBe(true);
      expect(child.kill).toHaveBeenCalledTimes(1);
      await expect(run).rejects.toThrow(/abort/i);
    } finally { child.emit("close", null, "SIGTERM"); }
  }

  for (const preAborted of [false, true]) {
    const child = childProcess(), controller = new AbortController();
    if (preAborted) controller.abort();
    const options: CancellableOptions = { signal: controller.signal, timeoutMs: 60_000 };
    const run = spawnDocker("fixture-docker")(["logs", ID], options);
    controller.abort();
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(child.kill).toHaveBeenCalledTimes(1);
    await expect(run).rejects.toThrow(/abort/i);
    child.emit("close", null, "SIGTERM");
  }
  for (const inherited of [false, true]) {
    const child = childProcess(), controller = new AbortController();
    const options: CancellableOptions = inherited ? Object.create({ signal: controller.signal }) as CancellableOptions : { signal: controller.signal };
    const run = spawnDocker("fixture-docker")(["logs", ID], options);
    if (inherited) controller.abort();
    child.emit("close", 0, null);
    await expect(run).resolves.toEqual(OK);
    controller.abort();
    expect(child.kill).not.toHaveBeenCalled();
  }
});

it("a slow reader keeps a bounded queue and is told how many lines were dropped", async () => {
  let emit!: NonNullable<DockerCallOptions["onStreamLine"]>, finish!: (result: DockerResult) => void;
  const completed = new Promise<DockerResult>((resolve) => { finish = resolve; });
  const docker: DockerRunner = (args, options) => {
    if (args[0] !== "logs") return Promise.resolve(identity());
    emit = options!.onStreamLine!;
    for (let index = 0; index < 1000; index += 1) emit(index % 2 === 0 ? "stdout" : "stderr", String(index));
    return completed;
  };
  const iterator = localDockerLogs({ ...input(), docker })[Symbol.asyncIterator]();
  expect(await iterator.next()).toEqual({ done: false, value: { kind: "line", stream: "stdout", line: "0" } });
  // The first burst still has unread lines; these must count toward the same queue limit.
  for (let index = 1000; index < 2500; index += 1) emit(index % 2 === 0 ? "stdout" : "stderr", String(index));
  finish(OK);
  const remaining: LocalLogEvent[] = [];
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) remaining.push(next.value);
  expect(remaining).toHaveLength(1001); // At most 1000 pending events, then the never-dropped end event.
  expect(remaining[0]).toEqual({ kind: "line", stream: "stderr", line: "[omega: 1500 log lines dropped while the reader was slow]" });
  expect(remaining.slice(1, -1)).toEqual(Array.from({ length: 999 }, (_, offset) => {
    const index = 1501 + offset;
    return { kind: "line", stream: index % 2 === 0 ? "stdout" : "stderr", line: String(index) };
  }));
  expect(remaining.at(-1)).toEqual({ kind: "end", reason: "complete" });
});

it("a stopped container reports no uptime", async () => {
  let running: unknown = false;
  const now = vi.fn(() => NOW), fetch = vi.spyOn(globalThis, "fetch");
  const docker: DockerRunner = async (args) => {
    if (args.includes("{{.State.Status}}")) return { ...OK, stdout: "exited\n" };
    if (args.at(-1) !== ID) return identity();
    return { ...OK, stdout: JSON.stringify({ state: { StartedAt: STARTED, Running: running, OOMKilled: false },
      restartCount: 2, image: "example/runtime:stopped" }) };
  };
  for (running of [false, undefined, "true"]) {
    expect(await localDockerStatus({ ...input(), docker, now })).toMatchObject({ state: "exited", runtime: {
      startedAt: STARTED, uptimeSeconds: null, restartCount: 2, image: "example/runtime:stopped", oomKilled: false
    } });
  }
  expect(now).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  // Use Running from the immutable-ID snapshot rather than the earlier status string.
  running = true;
  expect(await localDockerStatus({ ...input(), docker, now })).toMatchObject({ runtime: { uptimeSeconds: 3600 } });
  expect(now).toHaveBeenCalledOnce();
});

it("an aborted docker child that ignores SIGTERM is killed with SIGKILL after 2 s", async () => {
  vi.useFakeTimers();
  try {
    const stubborn = childProcess(), controller = new AbortController();
    const run = spawnDocker("fixture-docker")(["logs", ID], { signal: controller.signal, timeoutMs: 60_000 } as CancellableOptions);
    controller.abort();
    await expect(run).rejects.toThrow(/abort/i);
    expect(stubborn.kill).toHaveBeenCalledWith("SIGTERM");
    vi.advanceTimersByTime(1_999);
    expect(stubborn.kill).not.toHaveBeenCalledWith("SIGKILL");
    vi.advanceTimersByTime(1);
    expect(stubborn.kill).toHaveBeenCalledWith("SIGKILL");
    stubborn.emit("close", null, "SIGKILL");

    // A child that exits on SIGTERM in time is never force-killed.
    const polite = childProcess(), second = new AbortController();
    const quiet = spawnDocker("fixture-docker")(["logs", ID], { signal: second.signal } as CancellableOptions);
    second.abort();
    await expect(quiet).rejects.toThrow(/abort/i);
    polite.emit("close", null, "SIGTERM");
    vi.advanceTimersByTime(10_000);
    expect(polite.kill).toHaveBeenCalledTimes(1);
    expect(polite.kill).toHaveBeenCalledWith("SIGTERM");
  } finally { vi.useRealTimers(); }
});
