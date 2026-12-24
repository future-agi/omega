import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore } from "../stores/memory.js";
import {
  type DreamLockHost,
  dreamLockHolder,
  dreamLockHost,
  removeLockOfGoneProcess,
} from "./dream-lock-owner.js";
import { DreamingEngine } from "./engine.js";

const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function memoryFile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-dream-lock-"));
  dirs.push(dir);
  const file = path.join(dir, ".omega", "memory.json");
  await mkdir(path.dirname(file));
  const store = open(file);
  for (const content of ["Deploys go to eu-west-3", "Deploys go to eu-west-3"])
    await store.put({
      kind: "semantic",
      scope: "workspace",
      workspaceId: "w",
      content,
      importance: 0.5,
      tags: ["deploy"],
    });
  return file;
}
const open = (file: string): FileMemoryStore =>
  new FileMemoryStore(file, { encryption: { key: Buffer.alloc(32, 7) } });

/** A process that ended, or one that still runs. */
async function processId(runs: boolean): Promise<number> {
  const child = spawn(process.execPath, ["-e", runs ? "setInterval(() => {}, 1000)" : ""], {
    stdio: "ignore",
  });
  children.push(child);
  if (!runs) await once(child, "exit");
  else await once(child, "spawn");
  return child.pid!;
}
async function lockText(holder: {
  readonly pid: number;
  readonly at?: number;
  readonly host?: DreamLockHost | null;
}): Promise<string> {
  const host = holder.host === null ? undefined : (holder.host ?? (await dreamLockHost()));
  return JSON.stringify({
    dreamId: "dream_held",
    pid: holder.pid,
    acquiredAt: new Date(holder.at ?? Date.now()).toISOString(),
    ...host,
  });
}
const dreamOver = async (file: string, lock: string): Promise<unknown> => {
  await writeFile(`${file}.dream.lock`, lock);
  return new DreamingEngine({ store: open(file) }).runDreamCycle({}).then(
    (receipt) => receipt.status,
    (error: { readonly code?: string }) => error.code,
  );
};

describe("the lock of a dream", () => {
  it("is taken over at once when its process is gone on this machine", async () => {
    const file = await memoryFile();
    expect(await dreamOver(file, await lockText({ pid: await processId(false) }))).toBe("applied");
    expect(
      (await readdir(path.dirname(file))).filter((name) => name.includes(".dream.lock")),
    ).toEqual([]);
  });

  it("is waited for while its process id is in use, by whichever process", async () => {
    const file = await memoryFile();
    for (const pid of [await processId(true), process.pid])
      expect(await dreamOver(file, await lockText({ pid }))).toBe("DREAM_LOCKED");
  });

  it("is waited for when it was made elsewhere, or does not say where", async () => {
    const file = await memoryFile();
    const pid = await processId(false);
    const here = (await dreamLockHost())!;
    const others: Array<DreamLockHost | null> = [{ ...here, host: "another machine" }, null];
    if (here.bootedAt !== undefined)
      others.push({ ...here, bootedAt: here.bootedAt - 60 }, { host: here.host });
    for (const host of others)
      expect(await dreamOver(file, await lockText({ pid, host }))).toBe("DREAM_LOCKED");
  });

  it("still gives way when it is old, wherever it was made", async () => {
    const file = await memoryFile();
    const lock = await lockText({ pid: process.pid, host: null, at: Date.now() - 6 * 60_000 });
    expect(await dreamOver(file, lock)).toBe("applied");
  });

  it.each(["", "{", "null", "[]", '"text"', "7", '{"pid":1}', '{"pid":"1"}', '{"pid":-1}'])(
    "is waited for when it cannot be read (%s)",
    async (lock) => {
      expect(await dreamOver(await memoryFile(), lock)).toBe("DREAM_LOCKED");
    },
  );

  it("is removed by one of many that find it, and never when it has changed since", async () => {
    const file = `${await memoryFile()}.dream.lock`;
    const gone = await lockText({ pid: await processId(false) });
    for (let round = 0; round < 20; round += 1) {
      await writeFile(file, gone);
      const removed = await Promise.all(
        Array.from({ length: 8 }, () => removeLockOfGoneProcess(file, gone)),
      );
      expect(removed.filter(Boolean)).toHaveLength(1);
    }
    await writeFile(file, "a newer lock");
    expect(await removeLockOfGoneProcess(file, gone)).toBe(false);
    expect(await readFile(file, "utf8")).toBe("a newer lock");
  });
});
describe("who holds the lock of a dream", () => {
  const TTL = 5 * 60_000;
  /** A dream that was stopped after its first change, and the engine of the next program. */
  async function stopped(file: string): Promise<DreamingEngine> {
    const store = open(file);
    const inside = store as unknown as Record<
      "flush" | "load",
      (...given: unknown[]) => Promise<unknown>
    >;
    const flush = inside.flush.bind(store);
    let writes = 0;
    inside.flush = async (...given) => {
      const done = await flush(...given);
      if ((writes += 1) === 1) return done; // the entry in the log of the store
      inside.flush = inside.load = () => Promise.reject(new Error("the process is gone"));
      throw new Error("the process is gone");
    };
    await new DreamingEngine({ store }).runDreamCycle({}).catch(() => undefined);
    return new DreamingEngine({ store: open(file) });
  }
  it("is told apart by its age, its process and where it was made", async () => {
    const file = `${await memoryFile()}.dream.lock`;
    expect(await dreamLockHolder(file, TTL)).toBeUndefined();
    const pid = await processId(true);
    const here = (await dreamLockHost())!;
    for (const [holder, runs] of [
      [{ pid }, true],
      [{ pid, host: null }, true], // an earlier release did not say where
      [{ pid, at: Date.now() - TTL - 1_000 }, false],
      [{ pid: process.pid }, false],
      [{ pid: await processId(false) }, false],
      [{ pid, host: { ...here, host: "another machine" } }, false],
    ] as const) {
      await writeFile(file, await lockText(holder));
      expect(await dreamLockHolder(file, TTL), JSON.stringify(holder)).toMatchObject({
        dreamId: "dream_held",
        runs,
      });
    }
  });
  it("hides no stopped dream when it is old or names a process that has the id by chance", async () => {
    const file = await memoryFile();
    const engine = await stopped(file);
    const { dreamId } = (await engine.history())[0]!;
    const pid = await processId(true);
    const lock = async (at: number, id: number) =>
      writeFile(
        `${file}.dream.lock`,
        (await lockText({ pid: id, at })).replace("dream_held", dreamId),
      );
    await lock(Date.now(), pid);
    expect(await engine.history()).toEqual([]); // it runs
    for (const [at, id] of [
      [Date.now() - TTL - 1_000, pid],
      [Date.now(), process.pid],
    ] as const) {
      await lock(at, id);
      expect(await engine.history()).toMatchObject([{ dreamId, status: "applied", phases: [] }]);
    }
  });
  it("is named with the time it is free when its dream does not run, and else as running", async () => {
    const file = await memoryFile();
    const engine = new DreamingEngine({ store: open(file) });
    const at = Date.now();
    await writeFile(`${file}.dream.lock`, await lockText({ pid: process.pid, at }));
    await expect(engine.runDreamCycle({})).rejects.toThrow(
      `is still reserved for dream dream_held, which does not run here: it was stopped, or it runs on another machine or in another container. If it was stopped, a new dream or a rollback can start after ${new Date(at + TTL).toISOString()}.`,
    );
    await writeFile(`${file}.dream.lock`, await lockText({ pid: await processId(true) }));
    await expect(engine.runDreamCycle({})).rejects.toThrow("is already running on store");
  });
  it("keeps it for as long as the dream runs, and no longer", async () => {
    const file = await memoryFile();
    const store = open(file);
    for (const day of ["Monday", "Tuesday"])
      await store.put({
        kind: "episodic",
        scope: "workspace",
        workspaceId: "w",
        content: `The api deploy on ${day} went to the west region`,
        importance: 0.5,
        tags: ["deploy", "api"],
      });
    const taken = new Set<string>(); // the times the lock was taken or renewed at
    const receipt = await new DreamingEngine({ store }).runDreamCycle({
      lockTtlMs: 5_000,
      synthesizer: {
        synthesizeAbstraction: async () => {
          for (const end = Date.now() + 40_000; taken.size < 3 && Date.now() < end; ) {
            const text = await readFile(`${file}.dream.lock`, "utf8");
            taken.add((JSON.parse(text) as { acquiredAt: string }).acquiredAt);
            await new Promise((done) => setTimeout(done, 50));
          }
          return { content: "Deploys go to the west region" };
        },
      },
    });
    expect(receipt.metrics.abstractionsCreated).toBe(1);
    expect([...taken]).toHaveLength(3);
    expect([...taken]).toEqual([...taken].sort());
    expect(
      (await readdir(path.dirname(file))).filter((name) => name.includes(".dream.lock")),
    ).toEqual([]);
  }, 60_000);
});
