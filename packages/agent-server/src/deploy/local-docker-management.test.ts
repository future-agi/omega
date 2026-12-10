import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as publicApi from "../index.js";
import { spawnDocker, type DockerCallOptions, type DockerResult, type DockerRunner } from "./docker-runner.js";
import * as operations from "./local-docker-ops.js";
import * as records from "./local-record.js";

vi.mock("node:child_process", async (importActual) => ({
  ...await importActual<typeof import("node:child_process")>(), spawn: vi.fn()
}));

// Structural feature detection keeps BASE loadable: missing exports fail assertions, not collection.
type View = {
  readonly revision: number; readonly status: "live" | "replaced" | "failed"; readonly current: boolean;
  readonly image: string; readonly container: string; readonly createdAt: string;
  readonly bundleSha256: string; readonly source: "build" | "image";
};
type Event = { readonly kind: "line"; readonly stream: "stdout" | "stderr"; readonly line: string } |
  { readonly kind: "end"; readonly reason: "complete" | "container stopped" | "no such revision" | "no container" };
type Input = { readonly projectRoot: string; readonly name: string };
type LogInput = Input & { readonly revision?: number; readonly tail?: number; readonly follow?: boolean; readonly docker?: DockerRunner };
type StreamOptions = DockerCallOptions & { readonly onStreamLine?: (stream: "stdout" | "stderr", line: string) => void };
const features = operations as unknown as {
  localDockerRevisions?: (options: Input & { readonly docker?: DockerRunner }) => readonly View[] | undefined | Promise<readonly View[] | undefined>;
  localDockerLogs?: (options: LogInput) => AsyncIterable<Event>;
};
async function revisions(options: Input & { readonly docker?: DockerRunner }) {
  expect(features.localDockerRevisions, "localDockerRevisions export").toBeTypeOf("function");
  return features.localDockerRevisions!(options);
}
function logs(options: LogInput) {
  expect(features.localDockerLogs, "localDockerLogs export").toBeTypeOf("function");
  return features.localDockerLogs!(options);
}
async function collect(events: AsyncIterable<Event>) {
  const result: Event[] = [];
  for await (const event of events) result.push(event);
  return result;
}
const NAME = "management-fixture", PREFIX = records.DEFAULT_RESOURCE_PREFIX;
const NAMES = records.localNames(PREFIX, NAME), ID = "a".repeat(64);
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
let root: string;
const input = (): Input => ({ projectRoot: root, name: NAME });
const owner = () => createHash("sha256").update(realpathSync(root)).digest("hex");
function revision(number: number): records.LocalRevision {
  return { revision: number, image: NAMES.image(number), container: NAMES.container(number),
    createdAt: `2026-01-0${number}T00:00:00Z`, status: number === 2 ? "live" : "replaced",
    bundleSha256: String(number).repeat(64), contentSha256: "c".repeat(64) };
}
function record(current: number | null = 2): records.LocalDeploymentRecord {
  return { schema: records.LOCAL_RECORD_SCHEMA, name: NAME, prefix: PREFIX, port: 43123,
    volume: NAMES.volume, studio: false, current, revisions: [revision(2), revision(1)] };
}
function save(value = record()) { records.writeLocalRecord(root, value); }
function fakeDocker() {
  const calls: { args: readonly string[]; options: StreamOptions | undefined }[] = [];
  const state = {
    inspected: { ...OK, stdout: JSON.stringify({ id: ID, labels: {
      [records.LABELS.owner]: owner(), [records.LABELS.name]: NAME, [records.LABELS.prefix]: PREFIX
    } }) },
    running: true,
    log: async (_options: StreamOptions | undefined): Promise<DockerResult> => OK
  };
  const docker: DockerRunner = async (args, options) => {
    calls.push({ args: [...args], options });
    if (args[0] === "logs") return state.log(options);
    if (args[0] === "container" && args[1] === "inspect") {
      return args.includes("{{.State.Running}}") ? { ...OK, stdout: String(state.running) } : state.inspected;
    }
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  };
  return { docker, calls, state };
}
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "omega-local-management-")); });
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

describe("local Docker management", () => {
  it("exports both management functions from the public package", () => {
    const api = publicApi as unknown as Record<string, unknown>;
    expect(api.localDockerRevisions).toBeTypeOf("function");
    expect(api.localDockerLogs).toBeTypeOf("function");
    expect(api.localDockerRevisions).toBe(features.localDockerRevisions);
    expect(api.localDockerLogs).toBe(features.localDockerLogs);
  });

  it("returns undefined revisions for a missing record", async () => {
    expect(await revisions(input())).toBeUndefined();
  });

  it("projects revisions newest first with current markers and build or image sources", async () => {
    const image: records.LocalRevision = { revision: 3, image: "fixture/image:v3", container: NAMES.container(3),
      createdAt: "2026-01-03T00:00:00Z", status: "failed", source: "image", imageOwnership: "caller" };
    save({ ...record(), revisions: [revision(2), revision(1), image] });
    expect(await revisions(input())).toEqual([
      { revision: 3, image: image.image, container: image.container, createdAt: image.createdAt,
        status: "failed", current: false, source: "image", bundleSha256: "" },
      ...[2, 1].map((number) => {
        const { contentSha256: _content, ...item } = revision(number);
        return { ...item, current: number === 2, source: "build" };
      })
    ]);
    expect(records.readLocalRecord(root, NAME)?.revisions.map((item) => item.revision)).toEqual([2, 1, 3]);
  });

  it("keeps null-current and empty revision records distinct from missing records", async () => {
    save(record(null));
    expect((await revisions(input()))?.map((item) => item.current)).toEqual([false, false]);
    save({ ...record(null), revisions: [] });
    expect(await revisions(input())).toEqual([]);
  });

  it("rejects inherited required inputs and record fields", async () => {
    await expect(async () => revisions(Object.create(input()) as Input)).rejects.toThrow(/field|input|own/i);
    await expect(collect(logs(Object.create(input()) as LogInput))).rejects.toThrow(/field|input|own/i);
    const read = vi.spyOn(records, "readLocalRecord");
    read.mockReturnValue(Object.create(record()) as records.LocalDeploymentRecord);
    await expect(async () => revisions(input())).rejects.toThrow(/field|own/i);
    read.mockReturnValue({ ...record(), revisions: [Object.create(revision(2)) as records.LocalRevision] });
    await expect(async () => revisions(input())).rejects.toThrow(/field|own/i);
  });

  it("ignores inherited optional revision metadata", async () => {
    const { bundleSha256: _bundle, ...item } = revision(2);
    const inherited = Object.assign(Object.create({ source: "image", bundleSha256: "inherited" }), item) as records.LocalRevision;
    vi.spyOn(records, "readLocalRecord").mockReturnValue({ ...record(), revisions: [inherited] });
    expect((await revisions(input()))?.[0]).toMatchObject({ source: "build", bundleSha256: "" });
  });

  it("ends missing deployments and unknown revisions without calling Docker", async () => {
    const fake = fakeDocker();
    expect(await collect(logs({ ...input(), docker: fake.docker }))).toEqual([{ kind: "end", reason: "no container" }]);
    save();
    expect(await collect(logs({ ...input(), revision: 99, docker: fake.docker }))).toEqual([{ kind: "end", reason: "no such revision" }]);
    save(record(null));
    expect(await collect(logs({ ...input(), docker: fake.docker }))).toEqual([{ kind: "end", reason: "no such revision" }]);
    expect(fake.calls).toEqual([]);
  });

  it("streams current revision lines in arrival order through its verified immutable id", async () => {
    save();
    const fake = fakeDocker();
    fake.state.log = async (options) => {
      expect(options?.onStreamLine).toBeTypeOf("function");
      expect(options?.onLine).toBeUndefined();
      options?.onStreamLine?.("stdout", "2026-01-02T00:00:00Z first");
      options?.onStreamLine?.("stderr", "2026-01-02T00:00:01Z second");
      options?.onStreamLine?.("stdout", "");
      return { ...OK, stdout: "buffered output must not be replayed", stderr: "nor this" };
    };
    expect(await collect(logs({ ...input(), docker: fake.docker }))).toEqual([
      { kind: "line", stream: "stdout", line: "2026-01-02T00:00:00Z first" },
      { kind: "line", stream: "stderr", line: "2026-01-02T00:00:01Z second" },
      { kind: "line", stream: "stdout", line: "" }, { kind: "end", reason: "complete" }
    ]);
    expect(fake.calls.map((call) => call.args)).toEqual([
      ["container", "inspect", "--format", expect.stringContaining(".Config.Labels"), NAMES.container(2)],
      ["logs", "--timestamps", ID]
    ]);
    expect(fake.calls[1]?.options?.env).toBeUndefined();
  });

  it("selects an explicit revision and accepts both tail boundaries", async () => {
    save();
    for (const tail of [0, 100000]) {
      const fake = fakeDocker();
      expect(await collect(logs({ ...input(), revision: 1, tail, docker: fake.docker }))).toEqual([{ kind: "end", reason: "complete" }]);
      expect(fake.calls[0]?.args.at(-1)).toBe(NAMES.container(1));
      expect(fake.calls[1]?.args).toEqual(["logs", "--tail", String(tail), "--timestamps", ID]);
    }
  });

  it("rejects noninteger and out-of-range tails before Docker runs", async () => {
    save();
    const fake = fakeDocker();
    for (const tail of [-1, 1.5, 100001, NaN, Infinity, "2" as unknown as number]) {
      await expect(collect(logs({ ...input(), tail, docker: fake.docker }))).rejects.toThrow(/tail/i);
    }
    expect(fake.calls).toEqual([]);
  });

  it("ignores inherited optional log controls", async () => {
    save();
    const fake = fakeDocker();
    const options = Object.assign(Object.create({ revision: 1, tail: -1, follow: true }), input(), { docker: fake.docker }) as LogInput;
    expect(await collect(logs(options))).toEqual([{ kind: "end", reason: "complete" }]);
    expect(fake.calls[0]?.args.at(-1)).toBe(NAMES.container(2));
    expect(fake.calls[1]?.args).toEqual(["logs", "--timestamps", ID]);
  });

  it("refuses foreign, unlabelled, missing and malformed containers before reading logs", async () => {
    save();
    const labels = { [records.LABELS.owner]: owner(), [records.LABELS.name]: NAME, [records.LABELS.prefix]: PREFIX };
    const invalid = [
      { id: ID, labels: { ...labels, [records.LABELS.owner]: "another-root" } },
      { id: ID, labels: { ...labels, [records.LABELS.name]: "another-deploy" } },
      { id: ID, labels: { ...labels, [records.LABELS.prefix]: "another-prefix" } },
      { id: ID, labels: {} }, { id: ID, labels: null }, { labels }, { id: "mutable-name", labels }, null
    ].map((value) => ({ ...OK, stdout: JSON.stringify(value) }));
    invalid.push({ ...OK, stdout: "invalid inspection" }, { code: 1, stdout: "", stderr: "No such container" });
    for (const inspected of invalid) {
      const fake = fakeDocker();
      fake.state.inspected = inspected;
      expect(await collect(logs({ ...input(), docker: fake.docker }))).toEqual([{ kind: "end", reason: "no container" }]);
      expect(fake.calls).toHaveLength(1);
    }
  });

  it("yields lines before the Docker log process completes", async () => {
    save();
    const fake = fakeDocker();
    let finish!: () => void, emit!: NonNullable<StreamOptions["onStreamLine"]>;
    const completed = new Promise<void>((resolve) => { finish = resolve; });
    fake.state.log = async (options) => {
      emit = options!.onStreamLine!;
      emit("stdout", "first");
      await completed;
      emit("stderr", "last");
      return OK;
    };
    const iterator = logs({ ...input(), docker: fake.docker })[Symbol.asyncIterator]();
    try {
      expect(await iterator.next()).toEqual({ done: false, value: { kind: "line", stream: "stdout", line: "first" } });
      const next = iterator.next();
      emit("stderr", "while running");
      expect(await next).toEqual({ done: false, value: { kind: "line", stream: "stderr", line: "while running" } });
    } finally { finish(); }
    expect(await iterator.next()).toEqual({ done: false, value: { kind: "line", stream: "stderr", line: "last" } });
    expect(await iterator.next()).toEqual({ done: false, value: { kind: "end", reason: "complete" } });
    expect((await iterator.next()).done).toBe(true);
  });

  it("distinguishes stopped containers when follow finishes and inspects only the frozen id", async () => {
    save();
    for (const running of [false, true]) {
      const fake = fakeDocker();
      fake.state.running = running;
      expect(await collect(logs({ ...input(), follow: true, tail: 5, docker: fake.docker }))).toEqual([
        { kind: "end", reason: running ? "complete" : "container stopped" }
      ]);
      expect(fake.calls[1]?.args).toEqual(["logs", "--tail", "5", "--follow", "--timestamps", ID]);
      expect(fake.calls[2]?.args).toEqual(["container", "inspect", "--format", "{{.State.Running}}", ID]);
    }
  });

  it("does not report completion when Docker logs fails or the captured container disappears", async () => {
    save();
    const fake = fakeDocker();
    fake.state.log = async () => ({ code: 1, stdout: "", stderr: "No such container" });
    expect(await collect(logs({ ...input(), docker: fake.docker }))).toEqual([{ kind: "end", reason: "no container" }]);
    fake.state.log = async () => ({ code: 1, stdout: "", stderr: "daemon unavailable" });
    await expect(collect(logs({ ...input(), docker: fake.docker }))).rejects.toThrow(/logs/i);
    fake.state.log = async () => { throw new Error("runner unavailable"); };
    await expect(collect(logs({ ...input(), docker: fake.docker }))).rejects.toThrow("runner unavailable");
  });
});

function childProcess() {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  return child;
}

describe("Docker stream line callback", () => {
  it("separates partial lines by stream, preserves empty lines and flushes remainders", async () => {
    const child = childProcess(), lines: [string, string][] = [];
    const options: StreamOptions = { onStreamLine: (stream, line) => { lines.push([stream, line]); } };
    const result = spawnDocker("fixture-docker")(["logs", ID], options);
    child.stdout.emit("data", Buffer.from("out-part"));
    child.stderr.emit("data", Buffer.from("err-line\nerr-tail"));
    child.stdout.emit("data", Buffer.from("-done\n\nout-tail"));
    expect(lines).toEqual([["stderr", "err-line"], ["stdout", "out-part-done"], ["stdout", ""]]);
    child.emit("close", 0, null);
    await expect(result).resolves.toEqual({ code: 0, stdout: "out-part-done\n\nout-tail", stderr: "err-line\nerr-tail" });
    expect(lines.slice(3)).toEqual([["stdout", "out-tail"], ["stderr", "err-tail"]]);
  });

  it("preserves split UTF-8 characters independently for each stream", async () => {
    const child = childProcess(), lines: [string, string][] = [];
    const options: StreamOptions = { onStreamLine: (stream, line) => { lines.push([stream, line]); } };
    const result = spawnDocker("fixture-docker")(["logs", ID], options), euro = Buffer.from("€");
    child.stdout.emit("data", euro.subarray(0, 1));
    child.stderr.emit("data", Buffer.from("other\n"));
    child.stdout.emit("data", Buffer.concat([euro.subarray(1), Buffer.from("\n")]));
    child.emit("close", 0, null);
    await result;
    expect(lines).toEqual([["stderr", "other"], ["stdout", "€"]]);
  });

  it("adds stream callbacks without changing legacy onLine behavior", async () => {
    for (const withStream of [true, false]) {
      const child = childProcess(), legacy: string[] = [], lines: [string, string][] = [];
      const options: StreamOptions = { onLine: (line) => { legacy.push(line); },
        ...(withStream ? { onStreamLine: (stream: "stdout" | "stderr", line: string) => { lines.push([stream, line]); } } : {}) };
      const result = spawnDocker("fixture-docker")(["logs", ID], options);
      child.stdout.emit("data", Buffer.from("out"));
      child.stderr.emit("data", Buffer.from("err\n\n  \ntail"));
      child.emit("close", 0, null);
      await result;
      expect(legacy).toEqual(["outerr"]);
      expect(lines).toEqual(withStream ? [["stderr", "err"], ["stderr", ""], ["stderr", "  "], ["stdout", "out"], ["stderr", "tail"]] : []);
    }
  });
});

describe("local Docker revisions while a retired revision drains", () => {
  const RETIRED = "d".repeat(64), STATUS = ["container", "inspect", "--format", "{{.State.Status}}", RETIRED];
  function inspecting(answer: DockerResult | Error) {
    const calls: string[][] = [], options: (DockerCallOptions | undefined)[] = [];
    const docker: DockerRunner = async (args, given) => {
      calls.push([...args]); options.push(given);
      if (answer instanceof Error) throw answer;
      return answer;
    };
    return { docker, calls, options };
  }
  function draining(window?: unknown): records.LocalDeploymentRecord {
    return { ...record(), retiring: { revision: 1, containerId: RETIRED },
      revisions: [revision(2), { ...revision(1), ...(window === undefined ? {} : { drainTimeoutS: window }) } as records.LocalRevision] };
  }
  /** A deploy holding this deployment's lifecycle lock, as withLocalLifecycle records it. */
  function holdLifecycle(pid = process.pid, op = "deploy") {
    const directory = records.recordDirectory(realpathSync(root), NAME);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "lifecycle-lock.json"), JSON.stringify({ pid, startedAt: Date.now(), op, owner: "00000000-0000-4000-8000-000000000000" }));
  }
  const exitedPid = () => spawnSync(process.execPath, ["-e", ""]).pid;
  const MARKER = () => path.join(records.recordDirectory(realpathSync(root), NAME), "retired-stop.json");
  /** The marker a deploy's reclaim writes beside the record while it stops the retired container. */
  function markStopping(over: Record<string, unknown> = {}, raw?: string) {
    mkdirSync(path.dirname(MARKER()), { recursive: true });
    writeFileSync(MARKER(), raw ?? JSON.stringify({ revision: 1, containerId: RETIRED, pid: process.pid, startedAt: new Date().toISOString(), windowS: 45, ...over }));
  }
  const running = () => inspecting({ ...OK, stdout: "running\n" });

  it("marks the retired revision draining, with the stop's window, while a live deploy's marker names it, before any Docker call", async () => {
    save(record());
    const today = await revisions({ ...input(), docker: inspecting(new Error("not called")).docker });
    save(draining(45));
    markStopping();
    const fake = running();
    expect(await revisions({ ...input(), docker: fake.docker })).toEqual([today![0], { ...today![1], draining: true, drainSeconds: 45 }]);
    expect(fake.calls).toEqual([]);
    // The window shown is the one the stop was given (the marker's), not the record's.
    markStopping({ windowS: 30 });
    expect((await revisions({ ...input(), docker: fake.docker }))?.[1]).toMatchObject({ status: "replaced", draining: true, drainSeconds: 30 });
  });

  it("reads a retired container left running with no deploy stopping it as retired and still running", async () => {
    save(record());
    const today = await revisions({ ...input(), docker: inspecting(new Error("not called")).docker });
    save(draining(45));
    for (const hold of [() => undefined, () => holdLifecycle(exitedPid()), () => holdLifecycle(process.pid, "stop"),
      // A restart (or scale, env, rollback before its reclaim) holds the lock with op "deploy" and stops nothing.
      () => holdLifecycle(process.pid, "deploy")]) {
      hold();
      expect(await revisions({ ...input(), docker: running().docker })).toEqual([today![0], { ...today![1], draining: false, retiredRunning: true }]);
    }
  });

  it("does not trust a marker whose process is gone, whose window has passed, or that names another revision or container", async () => {
    save(record());
    const today = await revisions({ ...input(), docker: inspecting(new Error("not called")).docker });
    save(draining(45));
    holdLifecycle();
    const stale = new Date(Date.now() - (45 + 60) * 1000 - 1000).toISOString();
    for (const over of [{ pid: exitedPid() }, { startedAt: stale }, { revision: 2 }, { containerId: "e".repeat(64) }]) {
      markStopping(over);
      const fake = running();
      expect(await revisions({ ...input(), docker: fake.docker }), JSON.stringify(over)).toEqual([today![0], { ...today![1], draining: false, retiredRunning: true }]);
      expect(fake.calls).toEqual([STATUS]);
    }
    // Inside the window plus its grace, a live marker still reads draining.
    markStopping({ startedAt: new Date(Date.now() - (45 + 50) * 1000).toISOString() });
    expect((await revisions({ ...input(), docker: running().docker }))?.[1]).toMatchObject({ draining: true, drainSeconds: 45 });
  });

  it("does not trust a marker from the future (a clock step back) even with a live process", async () => {
    save(draining(45));
    markStopping({ startedAt: new Date(Date.now() + 6_000).toISOString() });
    expect((await revisions({ ...input(), docker: running().docker }))?.[1]).toMatchObject({ draining: false, retiredRunning: true });
    markStopping({ startedAt: new Date(Date.now() + 4_000).toISOString() });
    expect((await revisions({ ...input(), docker: running().docker }))?.[1]).toMatchObject({ draining: true, drainSeconds: 45 });
  });

  it("reads the marker only as a small regular file: a symlink, an oversized file or a FIFO is no marker, without blocking", async () => {
    save(draining(45));
    const good = JSON.stringify({ revision: 1, containerId: RETIRED, pid: process.pid, startedAt: new Date().toISOString(), windowS: 45 });
    const elsewhere = path.join(root, "elsewhere.json");
    writeFileSync(elsewhere, good);
    mkdirSync(path.dirname(MARKER()), { recursive: true });
    symlinkSync(elsewhere, MARKER());
    expect((await revisions({ ...input(), docker: running().docker }))?.[1], "symlink").toMatchObject({ draining: false, retiredRunning: true });
    rmSync(MARKER());
    markStopping({}, good + " ".repeat(4097 - good.length));
    expect((await revisions({ ...input(), docker: running().docker }))?.[1], "oversized").toMatchObject({ draining: false, retiredRunning: true });
    markStopping({}, good + " ".repeat(4096 - good.length));
    expect((await revisions({ ...input(), docker: running().docker }))?.[1], "at the cap").toMatchObject({ draining: true });
    rmSync(MARKER());
    if (spawnSync("mkfifo", [MARKER()]).status === 0) {
      expect((await revisions({ ...input(), docker: running().docker }))?.[1], "fifo").toMatchObject({ draining: false, retiredRunning: true });
    }
  });

  it("reads nothing and calls no Docker when nothing retires, even with a marker on disk", async () => {
    expect(typeof Reflect.get(records, "readRetiredStopMarker"), "the marker reader").toBe("function");
    const read = vi.spyOn(records, "readRetiredStopMarker" as keyof typeof records);
    save(record());
    markStopping();
    const fake = running();
    const views = await revisions({ ...input(), docker: fake.docker });
    expect(fake.calls).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    expect(views?.some((item) => Object.hasOwn(item, "draining") || Object.hasOwn(item, "retiredRunning"))).toBe(false);
  });

  it("keeps today's view for a stopped, missing or unreadable retired container", async () => {
    save(record());
    const unused = inspecting(new Error("not called"));
    const today = await revisions({ ...input(), docker: unused.docker });
    expect(unused.calls).toEqual([]);
    holdLifecycle();
    for (const answer of [{ ...OK, stdout: "exited\n" }, { code: 1, stdout: "", stderr: `Error: No such container: ${RETIRED}` },
      new Error("daemon unavailable")]) {
      save(draining(45));
      const fake = inspecting(answer);
      const views = await revisions({ ...input(), docker: fake.docker });
      expect(JSON.stringify(views)).toBe(JSON.stringify(today));
      expect(fake.calls).toEqual([STATUS]);
    }
  });

  it("bounds the retired container's state read, and a read that never answers keeps today's view", async () => {
    save(record());
    const today = await revisions({ ...input(), docker: inspecting(new Error("not called")).docker });
    save(draining(45));
    holdLifecycle();
    const answered = running();
    await revisions({ ...input(), docker: answered.docker });
    expect(answered.options).toEqual([{ timeoutMs: 5000 }]);
    vi.useFakeTimers();
    try {
      const calls: string[][] = [];
      const hung: DockerRunner = (args) => { calls.push([...args]); return new Promise<DockerResult>(() => undefined); };
      let settled: unknown = "pending";
      void revisions({ ...input(), docker: hung }).then((views) => { settled = views; });
      await vi.advanceTimersByTimeAsync(4999);
      expect(settled).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      expect(JSON.stringify(settled)).toBe(JSON.stringify(today));
      expect(calls).toEqual([STATUS]);
    } finally { vi.useRealTimers(); }
  });

  it("refuses to report the current revision, the live container or a row that is not replaced as draining", async () => {
    holdLifecycle();
    const read = vi.spyOn(records, "readLocalRecord");
    const current = running();
    // The current revision, even on a record that lists it as replaced.
    for (const value of [{ ...draining(45), retiring: { revision: 2, containerId: RETIRED } },
      { ...draining(45), retiring: { revision: 2, containerId: RETIRED }, revisions: [{ ...revision(2), status: "replaced" as const }, revision(1)] }]) {
      read.mockReturnValue(value);
      expect((await revisions({ ...input(), docker: current.docker }))?.some((item) => Object.hasOwn(item, "draining"))).toBe(false);
    }
    expect(current.calls).toEqual([]);
    const live = running();
    read.mockReturnValue({ ...draining(45), managed: { containerId: RETIRED } } as unknown as records.LocalDeploymentRecord);
    expect((await revisions({ ...input(), docker: live.docker }))?.some((item) => Object.hasOwn(item, "draining"))).toBe(false);
    expect(live.calls).toEqual([]);
    for (const status of ["failed", "live"] as const) {
      read.mockReturnValue({ ...draining(45), revisions: [revision(2), { ...revision(1), status }] });
      const views = await revisions({ ...input(), docker: running().docker });
      expect(views?.some((item) => Object.hasOwn(item, "draining") || Object.hasOwn(item, "retiredRunning"))).toBe(false);
    }
  });

  it("makes no Docker call for a non-hex id, an unrecorded revision, or an inherited retiring field", async () => {
    holdLifecycle();
    const read = vi.spyOn(records, "readLocalRecord");
    const inheritedId = Object.assign(Object.create({ containerId: RETIRED }) as object, { revision: 1 });
    const inheritedRevision = Object.assign(Object.create({ revision: 1 }) as object, { containerId: RETIRED });
    for (const retiring of [{ revision: 1, containerId: "--help" }, { revision: 7, containerId: RETIRED }, inheritedId, inheritedRevision]) {
      read.mockReturnValue({ ...draining(45), retiring } as unknown as records.LocalDeploymentRecord);
      const fake = running();
      const views = await revisions({ ...input(), docker: fake.docker });
      expect(fake.calls).toEqual([]);
      expect(views?.some((item) => Object.hasOwn(item, "draining") || Object.hasOwn(item, "retiredRunning"))).toBe(false);
    }
  });

  it("counts a malformed marker as no marker", async () => {
    save(draining(45));
    const good = { revision: 1, containerId: RETIRED, pid: process.pid, startedAt: new Date().toISOString(), windowS: 45 };
    const raws = ["not json", "[]", "null", JSON.stringify({ ...good, windowS: 0 }), JSON.stringify({ ...good, windowS: null }), JSON.stringify({ ...good, windowS: 1.5 }),
      JSON.stringify({ ...good, windowS: "45" }), JSON.stringify({ ...good, pid: 0 }), JSON.stringify({ ...good, pid: "1" }), JSON.stringify({ ...good, containerId: "--help" }),
      JSON.stringify({ ...good, startedAt: "soon" }), JSON.stringify({ ...good, revision: 0 }), JSON.stringify((({ pid: _pid, ...rest }) => rest)(good)),
      JSON.stringify({ __proto__: good })];
    for (const raw of raws) {
      markStopping({}, raw);
      const view = (await revisions({ ...input(), docker: running().docker }))?.[1];
      expect(view, raw).toMatchObject({ revision: 1, status: "replaced", draining: false, retiredRunning: true });
      expect(Object.hasOwn(view!, "drainSeconds"), raw).toBe(false);
    }
  });

  it("ignores an inherited or getter retiring field", async () => {
    holdLifecycle();
    const fake = running();
    const read = vi.spyOn(records, "readLocalRecord");
    read.mockReturnValue(Object.assign(Object.create({ retiring: { revision: 1, containerId: RETIRED } }) as records.LocalDeploymentRecord, record()));
    expect((await revisions({ ...input(), docker: fake.docker }))?.some((item) => Object.hasOwn(item, "draining"))).toBe(false);
    const getter = record();
    Object.defineProperty(getter, "retiring", { get: () => ({ revision: 1, containerId: RETIRED }), enumerable: true });
    read.mockReturnValue(getter);
    expect((await revisions({ ...input(), docker: fake.docker }))?.some((item) => Object.hasOwn(item, "draining"))).toBe(false);
    expect(fake.calls).toEqual([]);
  });
});
