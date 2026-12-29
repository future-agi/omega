import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DurableRunClaimError, FileDurableRunStore, InMemoryDurableRunStore } from "./runs.js";
import type { DurableRunCreate, DurableRunRecord } from "./runs.js";

/** The renames that put a new run file in its place, and what a test does just before one. */
const disk = vi.hoisted(() => ({
  written: 0,
  before: undefined as (() => Promise<void> | void) | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const rename: typeof real.rename = async (from, to) => {
    if (String(to).endsWith("runs.json")) {
      await disk.before?.();
      await real.rename(from, to);
      disk.written += 1;
      return;
    }
    await real.rename(from, to);
  };
  return { ...real, rename };
});

let folder: string;
let file: string;
let store: FileDurableRunStore;
beforeEach(() => {
  vi.stubEnv("OMEGA_STORE_ENCRYPTION", "off");
  folder = mkdtempSync(path.join(tmpdir(), "omega-run-file-"));
  file = path.join(folder, "runs.json");
  store = new FileDurableRunStore(file);
  disk.written = 0;
  disk.before = undefined;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

const run = (input: string, metadata?: DurableRunCreate["metadata"]): DurableRunCreate => ({
  agent: { id: "a", name: "A", instructions: "Synthetic work.", model: "synthetic" },
  input: { input },
  ...(metadata === undefined ? {} : { metadata }),
});
const onDisk = (): DurableRunRecord[] =>
  JSON.parse(readFileSync(file, "utf8")) as DurableRunRecord[];
const idsOnDisk = (): string[] => onDisk().map(({ id }) => id);
const seed = async (count: number): Promise<string[]> => {
  const made = await Promise.all(
    Array.from({ length: count }, (_, index) => store.create(run(`seed ${index}`))),
  );
  disk.written = 0;
  return made.map(({ id }) => id);
};
const outcome = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "done",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

describe("changes that wait for the run file together", () => {
  it("are written once, whichever store of the file they came through", async () => {
    const others = [
      new FileDurableRunStore(file),
      new FileDurableRunStore(path.relative(process.cwd(), file)),
    ];
    const made = await Promise.all(
      Array.from({ length: 30 }, (_, index) =>
        [store, ...others][index % 3]!.create(run(`${index}`)),
      ),
    );
    expect(disk.written).toBe(1);
    expect(idsOnDisk().sort()).toEqual(made.map(({ id }) => id).sort());
  });

  it("that come during a write are written together by the next one", async () => {
    await seed(3);
    const later: Promise<unknown>[] = [];
    disk.before = () => {
      disk.before = undefined;
      for (let index = 0; index < 10; index += 1) later.push(store.create(run(`later ${index}`)));
    };
    await store.create(run("first"));
    await Promise.all(later);
    expect(later).toHaveLength(10);
    expect(disk.written).toBe(2);
    expect(onDisk()).toHaveLength(14);
  });

  it("are made in the order they came, each on what the one before left", async () => {
    const [id] = await seed(1);
    const claims = await Promise.allSettled([
      store.claim(id!, { status: "running", startedAt: "2026-01-01T00:00:00.000Z" }, "queued"),
      store.claim(id!, { status: "running", startedAt: "2026-01-02T00:00:00.000Z" }, "queued"),
      store.checkpoint(id!, { status: "running", reason: "one" }),
      store.checkpoint(id!, { status: "running", reason: "two" }),
      store.heartbeat(id!, "2026-01-02T00:00:00.000Z"),
      store.update(id!, { status: "succeeded" }),
      store.recoverStale(
        id!,
        "2026-01-01T00:00:00.000Z",
        { status: "queued", reason: "stale" },
        { status: "queued" },
      ),
    ]);
    expect(claims.map(({ status }) => status)).toEqual([
      "fulfilled",
      "rejected",
      "fulfilled",
      "fulfilled",
      "fulfilled",
      "fulfilled",
      "fulfilled",
    ]);
    expect((claims[1] as PromiseRejectedResult).reason).toBeInstanceOf(DurableRunClaimError);
    expect((claims[6] as PromiseFulfilledResult<unknown>).value).toBeUndefined();
    expect(disk.written).toBe(1);
    expect(onDisk()[0]).toMatchObject({
      status: "succeeded",
      startedAt: "2026-01-01T00:00:00.000Z",
      checkpoints: [{ reason: "one" }, { reason: "two" }],
    });
  });

  it("make one run where several ask for the same one", async () => {
    const ask = () =>
      store.createIfAbsent(run("epoch", { key: "k" }), (records) =>
        records.some(({ metadata }) => metadata?.["key"] === "k"),
      );
    const made = await Promise.all([ask(), ask(), ask()]);
    expect(made.map((record) => record !== undefined)).toEqual([true, false, false]);
    expect(onDisk()).toHaveLength(1);
  });

  it("give no caller the live signal of another one's input", async () => {
    const [id] = await seed(1);
    const { signal } = new AbortController();
    const [own, other] = await Promise.all([
      store.update(id!, { input: { input: "again", signal } }),
      store.update(id!, { metadata: { seen: true } }),
    ]);
    expect(own.input.signal).toBe(signal);
    expect(Object.hasOwn(other.input, "signal")).toBe(false);
  });
});

describe("what a caller of the run file is told", () => {
  it("comes only after its change is in the file and the lock is free", async () => {
    let told = 0;
    let atRename = -1;
    disk.before = async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      atRename = told;
    };
    await Promise.all(
      Array.from({ length: 5 }, () =>
        store.create(run("x")).then((record) => {
          told += 1;
          expect(idsOnDisk()).toContain(record.id);
          expect(readdirSync(folder)).toEqual(["runs.json"]);
        }),
      ),
    );
    expect([atRename, told]).toEqual([0, 5]);
  });

  it("is its own error, and the others are written", async () => {
    const [id] = await seed(1);
    const outcomes = await Promise.all([
      outcome(store.create(run("before"))),
      outcome(store.update("durable_run_none", {})),
      outcome(store.create(run("no JSON", { big: 1n as unknown as number }))),
      outcome(
        store.createIfAbsent(run("asks"), () => {
          throw new Error("own check failed");
        }),
      ),
      outcome(store.update(id!, { metadata: { after: true } })),
    ]);
    expect(outcomes).toEqual([
      "done",
      "Durable run not found: durable_run_none",
      expect.stringContaining("BigInt"),
      "own check failed",
      "done",
    ]);
    expect(onDisk().map(({ input, metadata }) => [input.input, metadata])).toEqual([
      ["seed 0", { after: true }],
      ["before", undefined],
    ]);
  });

  it("is the error of the write, also for an answer that rested on what was not written", async () => {
    const [id] = await seed(1);
    const before = readFileSync(file, "utf8");
    disk.before = () => {
      throw new Error("no space left");
    };
    const outcomes = await Promise.all([
      outcome(store.heartbeat(id!, "never")), // rests on the file alone
      outcome(store.update("durable_run_none", {})),
      outcome(store.claim(id!, { status: "running" })),
      outcome(store.claim(id!, { status: "running" })), // refused only because of the claim that was lost
      outcome(store.create(run("lost"))),
    ]);
    expect(outcomes).toEqual([
      "done",
      "Durable run not found: durable_run_none",
      "no space left",
      "no space left",
      "no space left",
    ]);
    expect(readFileSync(file, "utf8")).toBe(before);
    disk.before = undefined;
    await store.claim(id!, { status: "running" });
    expect(onDisk().map(({ status }) => status)).toEqual(["running"]);
  });

  it("does not hold up what comes after a write that failed", async () => {
    const later: Promise<unknown>[] = [];
    disk.before = () => {
      disk.before = undefined;
      later.push(store.create(run("later")));
      throw new Error("no space left");
    };
    expect(await outcome(store.create(run("lost")))).toBe("no space left");
    await Promise.all(later);
    expect(onDisk().map(({ input }) => input.input)).toEqual(["later"]);
  });

  it("is a lock that was not free, with a wait of its own for one that came later", async () => {
    vi.stubEnv("OMEGA_FILE_STORE_LOCK_TIMEOUT_MS", "300");
    const lock = `${file}.lock`;
    mkdirSync(lock);
    writeFileSync(
      path.join(lock, "owner.json"),
      JSON.stringify({ pid: process.pid, token: "other", createdAt: new Date().toISOString() }),
    );
    const first = outcome(store.create(run("first")));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const second = outcome(store.create(run("second")));
    expect(await first).toContain("Timed out acquiring durable run store lock");
    rmSync(lock, { recursive: true });
    expect(await second).toBe("done");
    expect(onDisk().map(({ input }) => input.input)).toEqual(["second"]);
  });

  it("is what is wrong with a file that cannot be read, which stays as it is", async () => {
    writeFileSync(file, "[{");
    const outcomes = await Promise.all([
      outcome(store.create(run("a"))),
      outcome(store.create(run("b"))),
    ]);
    expect(outcomes.every((each) => each.includes("runs.json"))).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("[{");
    expect(disk.written).toBe(0);
  });
});

describe("the run file", () => {
  it("has the same bytes as before: two spaces, by age, and what is no run at the end", async () => {
    const newer = { someday: ["another version wrote this"] };
    const kept = (id: string, createdAt: string) => ({
      id,
      agent: run("").agent,
      input: { input: id },
      status: "queued",
      sessionId: "s",
      traceId: "t",
      createdAt,
      updatedAt: createdAt,
      checkpoints: [],
    });
    const [young, old] = [
      kept("young", "2026-01-02T00:00:00.000Z"),
      kept("old", "2026-01-01T00:00:00.000Z"),
    ];
    writeFileSync(file, JSON.stringify([young, newer, old]));
    const [updated] = await Promise.all([
      store.update("old", { status: "paused" }),
      store.update("young", { metadata: { n: 1 } }),
    ]);
    const [oldNow, youngNow] = [updated, await store.get("young")];
    expect(readFileSync(file, "utf8")).toBe(
      `${JSON.stringify([oldNow, youngNow, newer], null, 2)}\n`,
    );
  });

  it("is not written where nothing changed", async () => {
    const [id] = await seed(1);
    await Promise.all([
      store.heartbeat(id!, "never"),
      store.createIfAbsent(run("again"), () => true),
      store.recoverStale(id!, undefined, { status: "queued", reason: "x" }, {}),
      store.deleteMany([]),
      store.deleteMany(["durable_run_none"]),
    ]);
    expect(disk.written).toBe(0);
  });
});

describe.each([
  ["memory", () => new InMemoryDurableRunStore()],
  ["file", () => store],
] as const)("deleteMany of the %s store", (kind, open) => {
  it("takes the named runs out and says which were there", async () => {
    const runs = open();
    const made = await Promise.all(
      Array.from({ length: 6 }, (_, index) => runs.create(run(`${index}`))),
    );
    const ids = made.map(({ id }) => id);
    disk.written = 0;
    expect(await runs.deleteMany([ids[4]!, "durable_run_none", ids[1]!, ids[4]!])).toEqual([
      ids[4],
      ids[1],
    ]);
    expect((await runs.list()).map(({ id }) => id).sort()).toEqual(
      [ids[0], ids[2], ids[3], ids[5]].sort(),
    );
    expect(await runs.get(ids[1]!)).toBeUndefined();
    await expect(runs.update(ids[4]!, {})).rejects.toThrow("Durable run not found");
    expect(disk.written).toBe(kind === "file" ? 1 : 0);
  });
});

it("deletes hundreds of runs in one write, together with other changes that wait", async () => {
  const ids = await seed(300);
  const [gone, made] = await Promise.all([
    store.deleteMany(ids.slice(0, 250)),
    store.create(run("new")),
    store.deleteMany(ids.slice(200, 260)),
  ]);
  expect(gone).toHaveLength(250);
  expect(disk.written).toBe(1);
  expect(idsOnDisk()).toEqual([...ids.slice(260), made.id]);
});
