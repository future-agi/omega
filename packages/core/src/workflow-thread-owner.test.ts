// A thread's run and the process it runs in: a second process is refused while the first one lives, and goes on at once
// when the first one is gone, was refused itself, or failed between two rounds. Real child processes over one SQLite file.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOmega, type OmegaWorkflowRunOptions } from "./framework.js";
import { readProcessStart } from "./harness-os/runtime/process-owner.js";
import { SqliteWorkflowRunStore } from "./sqlite.js";
import {
  ownedRunningToken,
  releasedRunningToken,
  runningInAnotherProcess,
} from "./workflow-run-owner.js";
import { InMemoryWorkflowRunStore } from "./workflow-runs.js";
import { noteEffect, notedEffects, orderGraph } from "./workflow-thread-owner.fixture.js";
import {
  createWorkflowCheckpointer,
  WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY,
} from "./workflow-thread-checkpointer.js";

const CHILD = fileURLToPath(new URL("./workflow-thread-owner.child.ts", import.meta.url));

describe.skipIf(process.platform !== "linux")("a thread's run and its process", () => {
  let dir = "",
    db = "",
    effects = "";
  let store: SqliteWorkflowRunStore;
  const children: ChildProcess[] = [];
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-thread-owner-"));
    db = path.join(dir, "runs.sqlite");
    effects = path.join(dir, "effects");
    await mkdir(effects);
    store = await SqliteWorkflowRunStore.open(db);
  });
  afterEach(async () => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const ran = () => notedEffects(effects);
  function call(env: Record<string, string> = {}): { child: ChildProcess; ended: Promise<string> } {
    const child = spawn(process.execPath, ["--import", "tsx", CHILD, db, effects], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "inherit"],
    });
    children.push(child);
    let out = "";
    child.stdout!.on("data", (chunk) => {
      out += String(chunk);
    });
    return {
      child,
      ended: new Promise((resolve) =>
        child.once("close", () => resolve(out === "" ? "killed" : (JSON.parse(out) as string))),
      ),
    };
  }
  async function until(done: () => boolean): Promise<void> {
    const end = Date.now() + 60_000;
    while (!done()) {
      if (Date.now() > end) throw new Error(`Still waiting. Effects: ${ran().join(" ")}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  const here = (
    graph = orderGraph((name) => {
      noteEffect(effects, name);
    }),
    runs: SqliteWorkflowRunStore = store,
    options: OmegaWorkflowRunOptions = {},
  ) =>
    createOmega().runWorkflow(
      graph,
      { id: "o1" },
      {
        threadId: "order-1",
        checkpointer: createWorkflowCheckpointer({ store: runs }),
        ...options,
      },
    );
  const marker = async () =>
    (await store.listByThread("order-1", { limit: 1 }))[0]?.metadata?.[
      WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY
    ];

  it("a second process is refused while the first one is in a step, and every step runs once", async () => {
    const first = call({ HANG_IN: "charge" });
    await until(() => ran().includes("charge"));
    await expect(here()).rejects.toMatchObject({
      name: "WorkflowThreadBusyError",
      reason: "run_in_progress",
    });
    expect(await call().ended).toBe(
      "WorkflowThreadBusyError: The thread's newest run is still running; call again once it ends.",
    );
    expect(ran()).toEqual(["reserve", "charge"]);
    first.child.kill("SIGKILL");
  }, 90_000);

  it("a run that has saved no checkpoint yet is not seen, as the page says: the second process runs too", async () => {
    const first = call({ HANG_IN: "charge", DURABILITY: "exit" });
    await until(() => ran().includes("charge"));
    expect((await here()).status).toBe("succeeded");
    expect(ran()).toEqual(["reserve", "charge", "reserve", "charge", "ship"]);
    first.child.kill("SIGKILL");
  }, 90_000);

  it("the first call after a kill goes on at once, from the last saved round", async () => {
    const first = call({ HANG_IN: "ship" });
    await until(() => ran().includes("ship"));
    first.child.kill("SIGKILL");
    expect(await first.ended).toBe("killed");
    expect(await call().ended).toBe("succeeded");
    expect(ran()).toEqual(["reserve", "charge", "ship", "ship"]);
  }, 90_000);

  it("a cut-off run under a changed graph is refused each time and nothing runs again, then goes on with its own graph elsewhere", async () => {
    const first = call({ HANG_IN: "ship" });
    await until(() => ran().includes("ship"));
    first.child.kill("SIGKILL");
    await first.ended;
    const changed = orderGraph((name) => {
      noteEffect(effects, name);
    }, "audit");
    for (let i = 0; i < 3; i += 1)
      await expect(here(changed)).rejects.toMatchObject({ code: "workflow_graph_changed" });
    expect(ran()).toEqual(["reserve", "charge", "ship"]);
    // This process still lives, but it holds nothing: another one goes on at once.
    expect(await marker()).toMatch(/^workflow_checkpoint_run_[^@]+$/u);
    expect(await call().ended).toBe("succeeded");
    expect(ran()).toEqual(["reserve", "charge", "ship", "ship"]);
  }, 90_000);

  it("a call that threw between two rounds holds nothing, though its process still lives", async () => {
    const failing = await SqliteWorkflowRunStore.open(db);
    const append = failing.appendCheckpoint.bind(failing);
    let saves = 0;
    failing.appendCheckpoint = async (entry) => {
      saves += 1;
      if (saves === 3) throw new Error("disk full");
      return append(entry);
    };
    await expect(here(undefined, failing)).rejects.toThrow("disk full");
    failing.close();
    expect(await marker()).toMatch(/^workflow_checkpoint_run_[^@]+$/u);
    expect(await call().ended).toBe("succeeded");
  }, 90_000);

  it("a call whose options are refused holds nothing of the cut-off run it wanted to go on with", async () => {
    const first = call({ HANG_IN: "ship" });
    await until(() => ran().includes("ship"));
    first.child.kill("SIGKILL");
    await first.ended;
    for (const options of [{ maxConcurrency: 0 }, { maxSendItems: -1 }, { nodeCache: {} as never }])
      await expect(here(undefined, undefined, options)).rejects.toThrow(/must be/u);
    expect(await marker()).toMatch(/^workflow_checkpoint_run_[^@]+$/u);
    expect(await call().ended).toBe("succeeded");
    expect(ran()).toEqual(["reserve", "charge", "ship", "ship"]);
  }, 90_000);

  it("a store that is away for a moment: the thread is free for other processes soon after it is back", async () => {
    const failing = await SqliteWorkflowRunStore.open(db);
    let saves = 0,
      away = false;
    for (const method of ["appendCheckpoint", "saveIf", "get"] as const) {
      const real = failing[method].bind(failing) as (...args: unknown[]) => Promise<never>;
      failing[method] = async (...args: unknown[]) => {
        if (method === "appendCheckpoint" && (saves += 1) === 3) away = true;
        if (away) throw new Error("no connection");
        return real(...args);
      };
    }
    await expect(here(undefined, failing)).rejects.toThrow("no connection");
    expect(await marker()).toContain(`@${process.pid}/`);
    expect(await call().ended).toMatch(/^WorkflowThreadBusyError/u);
    away = false;
    await vi.waitFor(async () => expect(await marker()).not.toContain("@"), { timeout: 60_000 });
    failing.close();
    expect(await call().ended).toBe("succeeded");
  }, 120_000);

  /** A store on a disk that can be unmounted: it then finds no run, and saves only where the empty folder can be written. */
  async function onDisk(writable: boolean) {
    const runs = await SqliteWorkflowRunStore.open(db);
    const disk = { away: false, saves: 0 };
    const { appendCheckpoint, saveIf, get } = runs;
    runs.appendCheckpoint = async (entry) => {
      if (disk.away) throw new Error("permission denied");
      return appendCheckpoint.call(runs, entry);
    };
    runs.saveIf = async (id, build) => {
      if (!disk.away) return saveIf.call(runs, id, build);
      disk.saves += 1;
      if (!writable) throw new Error("permission denied");
      build(undefined);
      return undefined;
    };
    runs.get = async (id) => (disk.away ? undefined : get.call(runs, id));
    return { runs, disk };
  }

  it.each([
    ["a save fails", "permission denied", false],
    ["its caller throws, and the empty folder can be written", "client gone", true],
  ])(
    "a call that ends because %s while its disk is unmounted: the thread is free soon after the disk is back",
    async (_name, message, writable) => {
      const { runs, disk } = await onDisk(writable);
      const graph = orderGraph((name) => {
        noteEffect(effects, name);
        if (name === "ship") disk.away = true;
      });
      const onEvent = () => {
        if (disk.away && writable) throw new Error("client gone");
      };
      await expect(here(graph, runs, { onEvent })).rejects.toThrow(message);
      expect(await marker()).toContain(`@${process.pid}/`);
      expect(await call().ended).toMatch(/^WorkflowThreadBusyError/u);
      expect(disk.saves).toBe(1); // the later tries only read, so that no folder is made in the empty place
      disk.away = false;
      await vi.waitFor(async () => expect(await marker()).not.toContain("@"), { timeout: 60_000 });
      runs.close();
      expect(await call().ended).toBe("succeeded");
      expect(ran()).toEqual(["reserve", "charge", "ship", "ship"]);
    },
    120_000,
  );

  it("a run taken over just before its disk is unmounted is given back once the disk is there again", async () => {
    const first = call({ HANG_IN: "ship" });
    await until(() => ran().includes("ship"));
    first.child.kill("SIGKILL");
    await first.ended;
    const { runs, disk } = await onDisk(false);
    const saveIf = runs.saveIf.bind(runs);
    runs.saveIf = async (...args) => {
      const saved = await saveIf(...args);
      runs.saveIf = saveIf;
      disk.away = true;
      expect(saved).toBeDefined();
      throw new Error("connection lost");
    };
    await expect(here(undefined, runs)).rejects.toThrow("connection lost");
    expect(await marker()).toContain(`@${process.pid}/`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    disk.away = false;
    await vi.waitFor(async () => expect(await marker()).not.toContain("@"), { timeout: 60_000 });
    runs.close();
    expect(await call().ended).toBe("succeeded");
  }, 90_000);

  it("a thread that cannot be given back does not hold up another one", async () => {
    const failing = await SqliteWorkflowRunStore.open(db);
    const saveIf = failing.saveIf.bind(failing);
    const append = failing.appendCheckpoint.bind(failing);
    let broken = "",
      tries = 0;
    failing.appendCheckpoint = async (entry) => {
      if (ran().includes("charge")) throw new Error("no connection");
      return append(entry);
    };
    failing.saveIf = async (id, change) => {
      if (broken === "") broken = id;
      tries += 1;
      if (id === broken || tries < 3) throw new Error("no connection");
      return saveIf(id, change);
    };
    const failed = expect.objectContaining({ message: "no connection" });
    await expect(here(undefined, failing)).rejects.toEqual(failed);
    await rm(effects, { recursive: true });
    await mkdir(effects);
    await expect(here(undefined, failing, { threadId: "order-2" })).rejects.toEqual(failed);
    const second = async () =>
      (await store.listByThread("order-2"))[0]?.metadata?.[
        WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY
      ];
    expect(await second()).toContain(`@${process.pid}/`);
    await vi.waitFor(async () => expect(await second()).not.toContain("@"), { timeout: 60_000 });
    expect(await marker()).toContain(`@${process.pid}/`);
    failing.close();
  }, 90_000);

  /** Runs that wait in `charge` over a store whose writes fail while `full`, as on a full disk; reads go on. */
  function crowd() {
    const runs = new InMemoryWorkflowRunStore();
    const disk = { full: false, refused: 0 };
    let arrived = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    for (const method of ["appendCheckpoint", "saveIf", "save"] as const) {
      const real = runs[method].bind(runs) as (...args: unknown[]) => Promise<never>;
      runs[method] = async (...args: unknown[]) => {
        if (!disk.full) return real(...args);
        disk.refused += 1;
        throw new Error("disk full");
      };
    }
    const graph = orderGraph(async (name) => {
      if (name !== "charge") return;
      arrived += 1;
      await gate;
    });
    const checkpointer = createWorkflowCheckpointer({ store: runs });
    const start = (threads: number, prefix: string) =>
      Promise.allSettled(
        Array.from({ length: threads }, (_, i) =>
          createOmega().runWorkflow(
            graph,
            { id: "o1" },
            { threadId: `${prefix}-${i}`, checkpointer },
          ),
        ),
      );
    /** How many of the store's runs name this process. */
    const named = async () =>
      (await runs.list()).filter((record) =>
        String(record.metadata?.[WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY]).includes("@"),
      ).length;
    return { runs, disk, start, open, named, arrived: () => arrived };
  }

  it("calls that fail before they saved anything do not keep a thread from being given back", async () => {
    const { disk, start, open, named, arrived } = crowd();
    const going = start(1, "going");
    await until(() => arrived() === 1);
    disk.full = true;
    open();
    expect((await going)[0]).toMatchObject({ status: "rejected" });
    const late = await start(1_001, "late");
    expect(late.filter((end) => end.status === "rejected")).toHaveLength(1_001);
    expect(await named()).toBe(1);
    disk.full = false;
    await vi.waitFor(async () => expect(await named()).toBe(0), { timeout: 60_000 });
  }, 120_000);

  it("runs that were removed from the store meanwhile do not keep another thread from being given back", async () => {
    const { runs, disk, start, open, named, arrived } = crowd();
    const going = start(9, "going");
    await until(() => arrived() === 9);
    disk.full = true;
    open();
    await going;
    for (let i = 0; i < 8; i += 1) await runs.deleteByThread(`going-${i}`);
    expect(await named()).toBe(1);
    disk.full = false;
    await vi.waitFor(async () => expect(await named()).toBe(0), { timeout: 10_000 });
  }, 60_000);

  it("of more than a thousand runs that a store outage ends, the oldest above the thousand stay held, as the page says", async () => {
    const { disk, start, open, named, arrived } = crowd();
    const going = start(1_002, "going");
    await until(() => arrived() === 1_002);
    disk.full = true;
    open();
    await going;
    expect(await named()).toBe(1_002);
    const refused = disk.refused;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(disk.refused - refused).toBeLessThan(10); // a store that is away is not asked for all of them each time
    disk.full = false;
    await vi.waitFor(async () => expect(await named()).toBe(2), { timeout: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(await named()).toBe(2);
  }, 120_000);

  it("a mark that was saved although the store reported an error is taken back", async () => {
    const first = call({ HANG_IN: "ship" });
    await until(() => ran().includes("ship"));
    first.child.kill("SIGKILL");
    await first.ended;
    const failing = await SqliteWorkflowRunStore.open(db);
    const saveIf = failing.saveIf.bind(failing);
    let lost = false;
    failing.saveIf = async (...args) => {
      const saved = await saveIf(...args);
      if (lost) return saved;
      lost = true;
      throw new Error("connection lost");
    };
    await expect(here(undefined, failing)).rejects.toThrow("connection lost");
    failing.close();
    expect(await marker()).toMatch(/^workflow_checkpoint_run_[^@]+$/u);
    expect(await call().ended).toBe("succeeded");
  }, 90_000);

  it.each([
    ["that is terminated", { HANG_IN: "ship" }],
    ["that calls process.exit()", { EXIT_IN: "ship" }],
  ])(
    "a run in a worker thread %s holds nothing, though its process still lives",
    async (_name, env) => {
      const code = `const { workerData } = require("node:worker_threads");
        import("tsx/esm/api").then((api) => { api.register(); return import(workerData); });`;
      const worker = new Worker(code, {
        eval: true,
        argv: [db, effects],
        env: { ...process.env, ...env },
        workerData: pathToFileURL(CHILD).href,
      });
      const gone = new Promise((resolve) => worker.once("exit", resolve));
      await until(() => ran().includes("ship"));
      if ("HANG_IN" in env) await worker.terminate();
      await gone;
      expect(await marker()).toMatch(/^workflow_checkpoint_run_[^@]+$/u);
      expect(await call().ended).toBe("succeeded");
      expect(ran()).toEqual(["reserve", "charge", "ship", "ship"]);
    },
    90_000,
  );

  it.each([
    ["with a store that cannot take the name back", { saveIf: false, options: {} }],
    [
      "without a thread, for which no call is refused",
      { saveIf: true, options: { threadId: undefined } },
    ],
  ])("a run %s names no process", async (_name, { saveIf, options }) => {
    const plain = await SqliteWorkflowRunStore.open(db);
    if (!saveIf) plain.saveIf = undefined as never;
    const names: unknown[] = [];
    const append = plain.appendCheckpoint.bind(plain);
    plain.appendCheckpoint = async (entry) => {
      names.push(entry.metadata?.[WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY]);
      return append(entry);
    };
    expect((await here(undefined, plain, options as never)).status).toBe("succeeded");
    plain.close();
    expect(names[0]).toMatch(/^workflow_checkpoint_run_[^@]+$/u);
  });

  it("a killed process that its parent has not collected yet holds nothing", async () => {
    const parent = spawn("sh", ["-c", "sleep 600 & echo $!; exec sleep 600"], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    children.push(parent);
    const pid = Number(await new Promise((resolve) => parent.stdout!.once("data", resolve)));
    const start = readProcessStart(pid);
    const token = `id@${pid}/${start}/${encodeURIComponent(hostname())}`;
    expect(runningInAnotherProcess(token)).toBe(true);
    // The shell would collect its child; the sleep it turns into does not.
    await until(() => readFileSync(`/proc/${parent.pid}/stat`, "utf8").includes("(sleep)"));
    process.kill(pid, "SIGKILL");
    await until(() => /\) Z /u.test(readFileSync(`/proc/${pid}/stat`, "utf8")));
    expect(readProcessStart(pid)).toBe(start);
    expect(runningInAnotherProcess(token)).toBe(false);
  }, 90_000);

  it("a token of an earlier version names no process", async () => {
    const first = call({ HANG_IN: "ship" });
    await until(() => ran().includes("ship"));
    expect(await marker()).toContain(`@${first.child.pid}/`);
    await store.saveIf((await store.listByThread("order-1"))[0]!.id, (record) => ({
      workflow: record!.workflow,
      input: record!.input,
      run: record!.run,
      createdAt: record!.createdAt,
      metadata: {
        ...record!.metadata,
        [WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY]: "workflow_checkpoint_run_1",
      },
    }));
    expect((await here()).status).toBe("succeeded");
  }, 90_000);

  it("only a certainly running other process of this host counts", () => {
    const own = ownedRunningToken("id");
    expect(own).toBe(
      `id@${process.pid}/${readProcessStart(process.pid)}/${encodeURIComponent(hostname())}`,
    );
    expect(releasedRunningToken(own)).toBe("id");
    expect(releasedRunningToken("id")).toBe("id");
    expect(runningInAnotherProcess(undefined)).toBe(false);
    expect(runningInAnotherProcess("id")).toBe(false);
    expect(runningInAnotherProcess(own)).toBe(false); // this process: the checkpointer's own book decides
    const other = process.ppid,
      start = readProcessStart(other);
    expect(runningInAnotherProcess(`id@${other}/${start}/${encodeURIComponent(hostname())}`)).toBe(
      true,
    );
    expect(runningInAnotherProcess(`id@${other}/${start}/another-host`)).toBe(false);
    expect(runningInAnotherProcess(`id@${other}/${start}0/${encodeURIComponent(hostname())}`)).toBe(
      false,
    ); // a restarted container, a reused pid
  });
});
