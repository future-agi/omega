import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DockerCallOptions, DockerResult, DockerRunner } from "./docker-runner.js";
import { localDockerLogs } from "./local-docker-ops.js";
import * as records from "./local-record.js";

// Synthetic Docker runner and record only. Revision 1 is current; a "redeploy" makes revision 2 current.
type StreamOptions = DockerCallOptions & { readonly onStreamLine?: (stream: "stdout" | "stderr", line: string) => void };
type Event = { readonly kind: string; readonly [key: string]: unknown };
const NAME = "cutover-fixture", PREFIX = records.DEFAULT_RESOURCE_PREFIX;
const NAMES = records.localNames(PREFIX, NAME);
const ID = (revision: number) => String(revision).repeat(64);
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
let root: string;

function revision(number: number): records.LocalRevision {
  return { revision: number, image: NAMES.image(number), container: NAMES.container(number), createdAt: `2026-11-0${number}T00:00:00Z`,
    status: "live", bundleSha256: String(number).repeat(64), contentSha256: "c".repeat(64) };
}
function save(current: number, count = current): void {
  records.writeLocalRecord(root, { schema: records.LOCAL_RECORD_SCHEMA, name: NAME, prefix: PREFIX, port: 43123, volume: NAMES.volume,
    studio: false, current, revisions: Array.from({ length: count }, (_, index) => revision(index + 1)) });
}
const lockFile = () => path.join(records.recordDirectory(realpathSync(root), NAME), "lifecycle-lock.json");
function holdDeployLock(): void {
  writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, startedAt: Date.now(), op: "deploy", owner: "fixture" }), { mode: 0o600 });
}
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "omega-local-logs-cutover-")); save(1, 2); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** Each container's logs handler runs while its `docker logs` call is open; stopped containers report Running false. */
function fakeDocker(onLogs: Record<number, (emit: (line: string, stream?: "stdout" | "stderr") => void, options: StreamOptions | undefined) => Promise<void> | void>) {
  const calls: { args: string[]; signal: AbortSignal | undefined }[] = [];
  const owner = createHash("sha256").update(realpathSync(root)).digest("hex");
  const byId = (id: string) => [1, 2, 3].find((number) => ID(number) === id);
  // After a logs call ends the first state read finds the container stopped; a restore then finds it running again.
  const readsSinceLogs = new Map<string, number>();
  const docker: DockerRunner = async (args, options?: StreamOptions) => {
    calls.push({ args: [...args], signal: options?.signal });
    if (args[0] === "logs") {
      const number = byId(args.at(-1)!)!;
      await onLogs[number]?.((line, stream = "stdout") => options?.onStreamLine?.(stream, line), options);
      readsSinceLogs.set(args.at(-1)!, 0);
      return OK;
    }
    if (args.includes("{{.State.Running}}")) {
      const reads = readsSinceLogs.get(args.at(-1)!) ?? 0;
      readsSinceLogs.set(args.at(-1)!, reads + 1);
      return { ...OK, stdout: reads === 1 ? "true" : "false" };
    }
    const number = [1, 2, 3].find((item) => NAMES.container(item) === args.at(-1));
    if (number === undefined) return { code: 1, stdout: "", stderr: "No such container" };
    return { ...OK, stdout: JSON.stringify({ id: ID(number), labels: {
      [records.LABELS.owner]: owner, [records.LABELS.name]: NAME, [records.LABELS.prefix]: PREFIX } }) };
  };
  return { docker, calls, logs: () => calls.filter((call) => call.args[0] === "logs") };
}
async function collect(options: Parameters<typeof localDockerLogs>[0]): Promise<Event[]> {
  const events: Event[] = [];
  for await (const event of localDockerLogs(options)) events.push(event as Event);
  return events;
}
const view = (events: readonly Event[]) => events.map((event) => event.kind === "line" ? event.line : event);

describe("localDockerLogs follow across a revision cutover", () => {
  it("following the current revision continues on the next revision after a redeploy, with one revision marker", async () => {
    // A redeploy that commits the record before the old stream ends, and one that stops the old container first and
    // commits only after the new revision is healthy, while it holds the deployment's lifecycle lock.
    for (const ordering of ["committed", "locked"] as const) {
      save(1, 2);
      const fake = fakeDocker({
        1: (emit) => {
          emit("2026-11-02T12:00:00Z old revision");
          if (ordering === "committed") save(2);
          else {
            holdDeployLock();
            setTimeout(() => { save(2); rmSync(lockFile()); }, 400);
          }
        },
        2: (emit) => { emit("2026-11-02T12:00:05Z new revision"); }
      });
      const events = await collect({ projectRoot: root, name: NAME, follow: true, tail: 10, docker: fake.docker });
      expect(view(events), ordering).toEqual([
        "2026-11-02T12:00:00Z old revision", { kind: "revision", from: 1, to: 2 }, "2026-11-02T12:00:05Z new revision",
        { kind: "end", reason: "container stopped" }
      ]);
      // The new revision is read from its start, through its own verified immutable id.
      expect(fake.logs().map((call) => call.args), ordering).toEqual([
        ["logs", "--tail", "10", "--follow", "--timestamps", ID(1)], ["logs", "--follow", "--timestamps", ID(2)]
      ]);
    }
  });

  it("a failed redeploy that restores the followed revision resumes it where its stream ended", async () => {
    let segment = 0;
    const fake = fakeDocker({ 1: (emit) => {
      segment += 1;
      if (segment === 1) {
        emit("2026-11-02T12:00:00.250000000Z before the redeploy");
        holdDeployLock();
        setTimeout(() => { rmSync(lockFile()); }, 400);
      } else {
        // The same container again: Docker's inclusive --since repeats the last line read, which is not printed twice.
        emit("2026-11-02T12:00:00.250000000Z before the redeploy");
        emit("2026-11-02T12:00:00.250000001Z in the same millisecond, after it");
        emit("2026-11-02T12:00:09Z after the rollback");
      }
    } });
    // The resume bound is the Docker stamp of the last line read (the daemon's clock), not the host's.
    const events = await collect({ projectRoot: root, name: NAME, follow: true, docker: fake.docker });
    expect(view(events)).toEqual([
      "2026-11-02T12:00:00.250000000Z before the redeploy", { kind: "revision", from: 1, to: 1 },
      "2026-11-02T12:00:00.250000001Z in the same millisecond, after it", "2026-11-02T12:00:09Z after the rollback",
      { kind: "end", reason: "container stopped" }
    ]);
    expect(fake.logs()[1]?.args).toEqual(["logs", "--follow", "--since", "2026-11-02T12:00:00.250000000Z", "--timestamps", ID(1)]);
  });

  it("a restore resumes from a user --since later than the last line read", async () => {
    let segment = 0;
    const fake = fakeDocker({ 1: (emit) => {
      segment += 1;
      if (segment === 1) {
        emit("2026-11-02T12:00:00Z before the cutoff");
        holdDeployLock();
        setTimeout(() => { rmSync(lockFile()); }, 400);
      } else emit("2026-11-02T12:00:40Z after the cutoff");
    } });
    const events = await collect({ projectRoot: root, name: NAME, follow: true, since: "2026-11-02T12:00:30Z", docker: fake.docker });
    expect(view(events)).toEqual([{ kind: "revision", from: 1, to: 1 }, "2026-11-02T12:00:40Z after the cutoff",
      { kind: "end", reason: "container stopped" }]);
    expect(fake.logs()[1]?.args).toEqual(["logs", "--follow", "--since", "2026-11-02T12:00:30Z", "--timestamps", ID(1)]);
  });

  /** Revision `number` prints `first`, then a redeploy holds the lock and fails, restoring it; its resumed stream prints `second`. */
  function restoredOnce(first: (emit: (line: string, stream?: "stdout" | "stderr") => void) => void,
    second: (emit: (line: string, stream?: "stdout" | "stderr") => void) => void) {
    let segment = 0;
    return (emit: (line: string, stream?: "stdout" | "stderr") => void) => {
      segment += 1;
      if (segment === 1) { first(emit); holdDeployLock(); setTimeout(() => { rmSync(lockFile()); }, 400); } else second(emit);
    };
  }
  const HOST_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

  it("a restore resumes from the latest stamp read, though stdout and stderr lines arrive out of stamp order", async () => {
    const fake = fakeDocker({ 1: restoredOnce((emit) => {
      emit("2026-11-02T12:00:02Z later, on stdout");
      emit("2026-11-02T12:00:01Z earlier, on stderr", "stderr");
    }, (emit) => {
      emit("2026-11-02T12:00:01Z earlier, on stderr", "stderr");
      emit("2026-11-02T12:00:02Z later, on stdout");
      emit("2026-11-02T12:00:03Z after the rollback");
    }) });
    const events = await collect({ projectRoot: root, name: NAME, follow: true, docker: fake.docker });
    expect(view(events)).toEqual(["2026-11-02T12:00:02Z later, on stdout", "2026-11-02T12:00:01Z earlier, on stderr",
      { kind: "revision", from: 1, to: 1 }, "2026-11-02T12:00:03Z after the rollback", { kind: "end", reason: "container stopped" }]);
    expect(fake.logs()[1]?.args).toEqual(["logs", "--follow", "--since", "2026-11-02T12:00:02Z", "--timestamps", ID(1)]);
  });

  it("a restore resumes after a user --since equal to the last stamp read, without a repeat", async () => {
    const fake = fakeDocker({ 1: restoredOnce((emit) => { emit("2026-11-02T12:00:05Z at the cutoff"); }, (emit) => {
      emit("2026-11-02T12:00:05Z at the cutoff");
      emit("2026-11-02T12:00:06Z after the rollback");
    }) });
    const events = await collect({ projectRoot: root, name: NAME, follow: true, since: "2026-11-02T12:00:05Z", docker: fake.docker });
    expect(view(events)).toEqual(["2026-11-02T12:00:05Z at the cutoff", { kind: "revision", from: 1, to: 1 },
      "2026-11-02T12:00:06Z after the rollback", { kind: "end", reason: "container stopped" }]);
    expect(fake.logs()[1]?.args).toEqual(["logs", "--follow", "--since", "2026-11-02T12:00:05Z", "--timestamps", ID(1)]);
  });

  it("a restore with no stamped line read resumes from the host time and filters nothing", async () => {
    const fake = fakeDocker({ 1: restoredOnce((emit) => { emit("an undated line"); }, (emit) => {
      emit("2000-01-01T00:00:00Z an old stamp, kept");
      emit("2026-11-02T12:00:09Z after the rollback");
    }) });
    const events = await collect({ projectRoot: root, name: NAME, follow: true, docker: fake.docker });
    expect(view(events)).toEqual(["an undated line", { kind: "revision", from: 1, to: 1 }, "2000-01-01T00:00:00Z an old stamp, kept",
      "2026-11-02T12:00:09Z after the rollback", { kind: "end", reason: "container stopped" }]);
    const resumed = fake.logs()[1]?.args ?? [];
    expect(resumed.slice(0, 3)).toEqual(["logs", "--follow", "--since"]);
    expect(resumed[3]).toMatch(HOST_TIME);
  });

  it("after a switch, a restore of the new revision never resumes from the previous container's stamps", async () => {
    const fake = fakeDocker({
      1: (emit) => { emit("2026-11-02T12:00:05Z old revision"); save(2); },
      2: restoredOnce((emit) => { emit("an undated line from revision 2"); }, (emit) => { emit("2026-11-02T12:00:01Z revision 2 again"); })
    });
    const events = await collect({ projectRoot: root, name: NAME, follow: true, docker: fake.docker });
    expect(view(events)).toEqual(["2026-11-02T12:00:05Z old revision", { kind: "revision", from: 1, to: 2 }, "an undated line from revision 2",
      { kind: "revision", from: 2, to: 2 }, "2026-11-02T12:00:01Z revision 2 again", { kind: "end", reason: "container stopped" }]);
    const resumed = fake.logs()[2]?.args ?? [];
    expect(resumed.slice(0, 3)).toEqual(["logs", "--follow", "--since"]);
    expect(resumed[3]).toMatch(HOST_TIME);
    expect(resumed.slice(4)).toEqual(["--timestamps", ID(2)]);
  });

  it("--since reaches the next revision's docker logs and its filter after a switch", async () => {
    const fake = fakeDocker({
      1: (emit) => { emit("2026-11-02T12:00:04Z old revision"); save(2); },
      2: (emit) => { emit("2026-11-02T12:00:01Z before the cutoff"); emit("2026-11-02T12:00:05Z new revision"); }
    });
    const events = await collect({ projectRoot: root, name: NAME, follow: true, since: "2026-11-02T12:00:03Z", docker: fake.docker });
    expect(view(events)).toEqual(["2026-11-02T12:00:04Z old revision", { kind: "revision", from: 1, to: 2 },
      "2026-11-02T12:00:05Z new revision", { kind: "end", reason: "container stopped" }]);
    expect(fake.logs()[1]?.args).toEqual(["logs", "--follow", "--since", "2026-11-02T12:00:03Z", "--timestamps", ID(2)]);
  });

  it("an explicit --revision follow ends when that revision stops", async () => {
    const fake = fakeDocker({ 1: (emit) => { emit("2026-11-02T12:00:00Z old revision"); save(2); } });
    const events = await collect({ projectRoot: root, name: NAME, revision: 1, follow: true, docker: fake.docker });
    expect(view(events)).toEqual(["2026-11-02T12:00:00Z old revision", { kind: "end", reason: "container stopped" }]);
    expect(fake.logs()).toHaveLength(1);
  });

  it("teardown ends the follow", async () => {
    const fake = fakeDocker({ 1: (emit) => {
      emit("2026-11-02T12:00:00Z last words");
      rmSync(path.join(root, ".omega"), { recursive: true, force: true });
    } });
    const events = await collect({ projectRoot: root, name: NAME, follow: true, docker: fake.docker });
    expect(view(events)).toEqual(["2026-11-02T12:00:00Z last words", { kind: "end", reason: "container stopped" }]);
    expect(fake.logs()).toHaveLength(1);
    // A record that names a container this deployment does not own is never followed.
    save(1, 3);
    const foreign = fakeDocker({ 1: () => { save(3); } });
    const inspect = foreign.docker;
    const guarded: DockerRunner = async (args, options) => args.at(-1) === NAMES.container(3)
      ? { ...OK, stdout: JSON.stringify({ id: ID(3), labels: {} }) } : inspect(args, options);
    expect(view(await collect({ projectRoot: root, name: NAME, follow: true, docker: guarded }))).toEqual([{ kind: "end", reason: "no container" }]);
    expect(foreign.logs()).toHaveLength(1);
  });

  it("abort during the switch leaves no dangling docker logs process", async () => {
    // Closed while waiting for the redeploy to commit.
    const waiting = fakeDocker({ 1: (emit) => { emit("2026-11-02T12:00:00Z old revision"); holdDeployLock(); } });
    let iterator = localDockerLogs({ projectRoot: root, name: NAME, follow: true, docker: waiting.docker })[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ kind: "line" });
    const pending = iterator.next();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await iterator.return!(undefined);
    expect((await pending).done).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(waiting.logs()).toHaveLength(1);
    expect(waiting.calls.every((call) => call.signal === undefined || call.signal.aborted)).toBe(true);
    rmSync(lockFile());
    // Closed right after the revision marker: the next revision's logs process is never started.
    save(1, 2);
    const switching = fakeDocker({ 1: () => { save(2); } });
    iterator = localDockerLogs({ projectRoot: root, name: NAME, follow: true, docker: switching.docker })[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual({ kind: "revision", from: 1, to: 2 });
    await iterator.return!(undefined);
    expect(switching.logs()).toHaveLength(1);
    expect(switching.calls.every((call) => call.signal === undefined || call.signal.aborted)).toBe(true);
  });
});
