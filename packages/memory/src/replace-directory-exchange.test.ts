/**
 * A replace commits with one rename, and a rename looks up the parent of its source and the parent of its target one after the other. These tests put
 * an exchange of the store directory with another (real) directory exactly between those two lookups, every time, through a mock of `node:fs` that
 * only this file installs: the source parent is opened, the two directories trade places, the target parent is looked up, and the entry moves between
 * the two parents the lookups found. That is what the kernel does when another process exchanges the directories inside the call. The other directory
 * must keep its own bytes, for every writer in the memory package that replaces a file by rename.
 *
 * The second half turns the `/proc/self/fd` route off: a normal save still works, and a save that landed in the other directory is refused.
 * Synthetic fixtures (Ana, Bo); the real filesystem; Linux only (the mock needs directory descriptors with `/proc/self/fd`).
 */
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fakeKuzu,
  faissRecord,
  media,
  mediaTenant,
  openFaiss,
  PINNED_STORES,
  treeOf,
} from "./pinned-stores.test-support.js";

const seam = vi.hoisted(() => ({
  /** The two directories to exchange inside the next matching two-name call; undefined: no exchange. */
  exchange: undefined as
    | {
        readonly a: string;
        readonly b: string;
        readonly match: (to: string) => boolean;
        readonly back: boolean;
      }
    | undefined,
  /** What another process does right before a directory is made, by its name. */
  beforeMkdir: undefined as ((name: string) => void) | undefined,
  /** The two directories to exchange just before the next matching call that opens, reads or removes one name; `back` puts them back right after it. */
  around: undefined as
    | {
        readonly a: string;
        readonly b: string;
        readonly match: (call: string, name: string) => boolean;
        readonly back: boolean;
      }
    | undefined,
  /** What another process does right after the next rename onto a name or unlink of one. */
  after: undefined as ((name: string) => void) | undefined,
  /** Directories count their links as on macOS: two and one for each entry, also when they were removed. */
  macLinks: false,
  /** What another process does right before a directory is made, by its name. */
  beforeMkdir: undefined as ((name: string) => void) | undefined,
  /** The file system type `statfs` reports for every directory. */
  fileSystem: undefined as number | undefined,
  /** True: `/proc/self/fd/<fd>/.` answers with another directory's identity, as a stand-in for `/proc` would. */
  procOther: false,
  /** Calls that were run with an exchange inside or around them. */
  hits: 0,
  /** True: `/proc/self/fd` answers as on a host where it is missing. */
  procOff: false,
  /** Names passed to `fsync`, by the real path of the descriptor. */
  synced: [] as string[],
}));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const isProc = (file: unknown): boolean =>
    typeof file === "string" && file.startsWith("/proc/self/fd");
  const missing = (call: string): Error =>
    Object.assign(new Error(`ENOENT: no such file or directory, ${call}`), {
      code: "ENOENT",
      syscall: call,
    });
  const guard = <F extends (...args: never[]) => unknown>(call: string, fn: F): F =>
    ((...args: Parameters<F>) => {
      if (seam.procOff && args.some(isProc)) throw missing(call);
      const plan = seam.around;
      if (
        plan === undefined ||
        typeof args[0] !== "string" ||
        !plan.match(call, path.basename(args[0]))
      )
        return fn(...args);
      seam.around = undefined;
      seam.hits += 1;
      trade(plan.a, plan.b);
      try {
        return fn(...args);
      } finally {
        if (plan.back) trade(plan.a, plan.b);
      }
    }) as unknown as F;
  /** `fn`, then what another process does right after it. */
  const followed = <F extends (...args: never[]) => unknown>(fn: F): F =>
    ((...args: Parameters<F>) => {
      const after = seam.after;
      seam.after = undefined;
      const out = fn(...args);
      after?.(path.basename(args.at(-1) as string));
      seam.after ??= after;
      return out;
    }) as unknown as F;
  const trade = (a: string, b: string): void => {
    real.renameSync(a, `${a}.trade`);
    real.renameSync(b, a);
    real.renameSync(`${a}.trade`, b);
  };
  /** One rename or link as the kernel runs it: the source parent's lookup, the exchange, the target parent's lookup, then the move between the two. */
  const twoNames =
    (fn: (from: string, to: string) => void) =>
    (from: string, to: string): void => {
      if (seam.procOff && (isProc(from) || isProc(to))) throw missing("rename");
      const plan = seam.exchange;
      if (plan === undefined || !plan.match(to)) return fn(from, to);
      seam.hits += 1;
      const directory = real.constants.O_RDONLY | real.constants.O_DIRECTORY;
      const source = real.openSync(
        real.realpathSync(from.slice(0, from.lastIndexOf("/"))),
        directory,
      );
      trade(plan.a, plan.b);
      let target: number | undefined;
      try {
        target = real.openSync(`${to.slice(0, to.lastIndexOf("/"))}/.`, directory);
        fn(
          `/proc/self/fd/${source}/${path.basename(from)}`,
          `/proc/self/fd/${target}/${path.basename(to)}`,
        );
      } finally {
        if (plan.back) trade(plan.a, plan.b);
        real.closeSync(source);
        if (target !== undefined) real.closeSync(target);
      }
    };
  const mocked = {
    ...real,
    renameSync: followed(twoNames(real.renameSync as (from: string, to: string) => void)),
    linkSync: twoNames(real.linkSync as (from: string, to: string) => void),
    openSync: guard("open", real.openSync),
    readFileSync: guard("readFile", real.readFileSync as never),
    copyFileSync: guard("copyFile", real.copyFileSync),
    statSync: guard("stat", ((file: string, ...rest: never[]) =>
      real.statSync(
        seam.procOther && isProc(file) && file.endsWith("/.") ? "/" : file,
        ...rest,
      )) as never),
    lstatSync: guard("lstat", real.lstatSync as never),
    existsSync: ((file: string) =>
      !(seam.procOff && isProc(file)) && real.existsSync(file)) as typeof real.existsSync,
    readdirSync: guard("scandir", real.readdirSync as never),
    opendirSync: guard("opendir", real.opendirSync as never),
    fstatSync: ((fd, options) => {
      const found = real.fstatSync(fd, options as never) as unknown as ReturnType<
        typeof real.fstatSync
      >;
      if (seam.macLinks && options === undefined && found.isDirectory())
        found.nlink = 2 + (found.nlink === 0 ? 0 : real.readdirSync(`/proc/self/fd/${fd}`).length);
      return found;
    }) as typeof real.fstatSync,
    mkdirSync: ((at, options) => {
      seam.beforeMkdir?.(path.basename(String(at)));
      return real.mkdirSync(at, options as never);
    }) as typeof real.mkdirSync,
    statfsSync: (at: string) => {
      const found = real.statfsSync(at);
      return seam.fileSystem === undefined ? found : { ...found, type: seam.fileSystem };
    },
    unlinkSync: followed(guard("unlink", real.unlinkSync)),
    fsyncSync: (fd: number): void => {
      seam.synced.push(real.realpathSync(`/proc/self/fd/${fd}`));
      real.fsyncSync(fd);
    },
  };
  return { ...mocked, default: mocked };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const fs = await import("node:fs");
  const isProc = (file: unknown): boolean =>
    typeof file === "string" && file.startsWith("/proc/self/fd");
  const guard = <F extends (...args: never[]) => Promise<unknown>>(call: string, fn: F): F =>
    (async (...args: Parameters<F>) => {
      if (seam.procOff && args.some(isProc))
        throw Object.assign(new Error(`ENOENT: no such file or directory, ${call}`), {
          code: "ENOENT",
          syscall: call,
        });
      const plan = seam.around;
      if (
        plan === undefined ||
        typeof args[0] !== "string" ||
        !plan.match(call, path.basename(args[0]))
      )
        return fn(...args);
      seam.around = undefined;
      seam.hits += 1;
      const trade = (): void => {
        fs.renameSync(plan.a, `${plan.a}.trade`);
        fs.renameSync(plan.b, plan.a);
        fs.renameSync(`${plan.a}.trade`, plan.b);
      };
      trade();
      try {
        return await fn(...args);
      } finally {
        if (plan.back) trade();
      }
    }) as unknown as F;
  const mocked = {
    ...real,
    rename: async (from: string, to: string) => fs.renameSync(from, to),
    link: async (from: string, to: string) => fs.linkSync(from, to),
    open: guard("open", real.open as never),
    readFile: guard("readFile", real.readFile as never),
    stat: guard("stat", real.stat as never),
    lstat: guard("lstat", real.lstat as never),
    readdir: guard("scandir", real.readdir as never),
    rm: guard("rm", real.rm as never),
  };
  return { ...mocked, default: mocked };
});

type Modules = {
  readonly log: typeof import("./event-log/index.js");
  readonly contracts: typeof import("./contracts.js");
  readonly memory: typeof import("./stores/memory.js");
  readonly lock: typeof import("./memory-file-lock.js");
  readonly write: typeof import("./store-file-write.js");
  readonly repair: typeof import("./event-log/repair.js");
};
/** Fresh modules: the route decision and the directory pins are kept per process. */
async function modules(): Promise<Modules> {
  vi.resetModules();
  return {
    log: await import("./event-log/index.js"),
    contracts: await import("./contracts.js"),
    memory: await import("./stores/memory.js"),
    lock: await import("./memory-file-lock.js"),
    write: await import("./store-file-write.js"),
    repair: await import("./event-log/repair.js"),
  };
}

let top = "";
let ana = "";
let bo = "";
let loaded: Modules;
beforeEach(async () => {
  loaded = await modules();
  top = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-replace-exchange-")));
  ana = path.join(top, "ana");
  bo = path.join(top, "bo");
  mkdirSync(ana);
  mkdirSync(bo);
}, 60_000); // the first load transforms the whole package
afterEach(() => {
  seam.exchange = undefined;
  seam.around = undefined;
  seam.after = undefined;
  seam.beforeMkdir = undefined;
  seam.macLinks = false;
  seam.fileSystem = undefined;
  seam.hits = 0;
  seam.procOff = false;
  seam.procOther = false;
  seam.synced = [];
  rmSync(top, { recursive: true, force: true });
});

/** The regular files of a directory (a lock kept as a dangling link holds no data). */
const files = (directory: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(directory)
      .sort()
      .filter((name) => lstatSync(path.join(directory, name)).isFile())
      .map((name) => [name, readFileSync(path.join(directory, name), "utf8")]),
  );
/** Exchange the two directories inside the next rename or link to `name`; `back` puts them back before the call returns. */
const exchangeInside = (name: string | RegExp, back: boolean): void => {
  seam.exchange = {
    a: ana,
    b: bo,
    back,
    match: (to) =>
      typeof name === "string" ? path.basename(to) === name : name.test(path.basename(to)),
  };
};
/** Exchange the two directories just before the next `call` on `name`; `back` puts them back right after it. */
const exchangeAround = (call: string, name: string | RegExp, back: boolean): void => {
  seam.around = {
    a: ana,
    b: bo,
    back,
    match: (made, on) => made === call && (typeof name === "string" ? on === name : name.test(on)),
  };
};
/** Trade the two directories now. */
const exchangeNow = (): void => {
  renameSync(ana, path.join(top, "t"));
  renameSync(bo, ana);
  renameSync(path.join(top, "t"), bo);
};
/** Ana's and Bo's directories, wherever they are now (told apart by the inode each had before the call). */
function whereabouts(): () => { readonly ana: string; readonly bo: string } {
  const inode = statSync(ana).ino;
  return () => (statSync(ana).ino === inode ? { ana, bo } : { ana: bo, bo: ana });
}

const record = {
  scope: "workspace" as const,
  workspaceId: "w",
  kind: "semantic" as const,
  tags: [] as string[],
  importance: 0.5,
  metadata: { omegaRetentionClass: "operational" },
};
const producer = { id: "w", source: "learning" as const };

describe.skipIf(process.platform !== "linux")(
  "a directory exchanged between the two lookups of a replace",
  () => {
    for (const back of [true, false]) {
      const how = back ? "and put back before the call returns" : "and left exchanged";

      it(`event log erase, ${how}: the log rewrite does not replace Bo's log`, async () => {
        const { log, contracts } = loaded;
        const scope = contracts.createMemoryScopeRef({
          id: "scope-a",
          scope: "agent",
          orgId: "acme",
          agentId: "a",
        });
        const file = path.join(ana, "events.jsonl");
        const own = log.createMemoryEventLog({ filePath: file, fsync: false });
        const target = own.append({
          kind: "claim",
          scope,
          producer,
          content: { text: "Ana's secret CANARY_1" },
        });
        writeFileSync(path.join(bo, "events.jsonl"), "Bo's log\n");
        const at = whereabouts();
        exchangeInside("events.jsonl", back);
        let ok = true;
        try {
          own.erase(target.id, { reason: "subject erasure", producer });
        } catch {
          ok = false;
        }
        seam.exchange = undefined;
        expect(seam.hits).toBe(1);
        expect(files(at().bo)).toEqual({ "events.jsonl": "Bo's log\n" });
        expect(files(at().ana)["events.jsonl"]).not.toContain("CANARY_1"); // the rewrite is in Ana's own directory
        expect(ok).toBe(back); // left exchanged: the path no longer names Ana's directory, so the erase is not reported as complete
        expect(Object.keys(files(at().ana)).sort()).toEqual([
          "events.jsonl",
          "events.jsonl.anchor.json",
        ]); // no temp is left
      });

      it(`event log anchor, ${how}: the anchor replace does not replace Bo's anchor`, async () => {
        const { log, contracts } = loaded;
        const scope = contracts.createMemoryScopeRef({
          id: "scope-a",
          scope: "agent",
          orgId: "acme",
          agentId: "a",
        });
        const own = log.createMemoryEventLog({
          filePath: path.join(ana, "events.jsonl"),
          fsync: false,
        });
        own.append({ kind: "claim", scope, producer, content: { text: "one" } });
        writeFileSync(path.join(bo, "events.jsonl.anchor.json"), "Bo's anchor\n");
        const at = whereabouts();
        exchangeInside("events.jsonl.anchor.json", back);
        own.append({ kind: "claim", scope, producer, content: { text: "two" } });
        seam.exchange = undefined;
        expect(seam.hits).toBe(1);
        expect(files(at().bo)).toEqual({ "events.jsonl.anchor.json": "Bo's anchor\n" });
        expect(JSON.parse(files(at().ana)["events.jsonl.anchor.json"]!)).toMatchObject({ seq: 1 });
      });

      it(`document store put, ${how}: the publish does not replace Bo's document`, async () => {
        const { memory } = loaded;
        const store = new memory.FileMemoryStore(path.join(ana, "memory.json"), {
          embedder: null,
          selector: null,
          encryption: false,
          readLog: false,
          lockTimeoutMs: 250,
        } as never);
        await store.put({ ...record, content: "Ana's first entry" });
        writeFileSync(path.join(bo, "memory.json"), "Bo's document\n");
        const at = whereabouts();
        exchangeInside("memory.json", back);
        const outcome = await store.put({ ...record, content: "Ana's second entry" }).then(
          () => "saved",
          () => "refused",
        );
        seam.exchange = undefined;
        expect(seam.hits).toBe(1);
        expect(files(at().bo)).toEqual({ "memory.json": "Bo's document\n" });
        expect(files(at().ana)["memory.json"]).toContain("Ana's second entry");
        expect(outcome).toBe(back ? "saved" : "refused");
        expect(
          Object.keys(files(at().ana)).filter(
            (name) =>
              /\.(tmp|lock)$/.test(name) &&
              name.startsWith("memory.json.") &&
              !name.includes("selection-dispatch"),
          ),
        ).toEqual([]);
      });

      it(`the shared replace helpers, ${how}: Bo's file keeps its bytes`, async () => {
        const { write, lock } = loaded;
        const writers: Array<readonly [string, (file: string) => void | Promise<void>]> = [
          ["writeStoreFileSync", (file) => write.writeStoreFileSync(file, "new\n")],
          ["writeStoreFile", (file) => write.writeStoreFile(file, "new\n")],
          ["writeFileAtomically", (file) => lock.writeFileAtomically(file, "new\n")],
          ["writeFileExclusively", (file) => lock.writeFileExclusively(file, async () => "new\n")],
        ];
        for (const [name, run] of writers) {
          rmSync(ana, { recursive: true });
          mkdirSync(ana);
          rmSync(bo, { recursive: true });
          mkdirSync(bo);
          writeFileSync(path.join(ana, "side.json"), "old\n");
          writeFileSync(path.join(bo, "side.json"), "Bo's side file\n");
          const at = whereabouts();
          seam.hits = 0;
          exchangeInside("side.json", back);
          try {
            await run(path.join(ana, "side.json"));
          } catch {
            /* a refusal is allowed when the directories stay exchanged */ expect(back, name).toBe(
              false,
            );
          }
          seam.exchange = undefined;
          expect(seam.hits, name).toBe(1);
          expect(files(at().bo), name).toEqual({ "side.json": "Bo's side file\n" });
          expect(files(at().ana), name).toEqual({ "side.json": "new\n" });
        }
      });

      it(`event log repair, ${how}: neither the cut log nor the new anchor replaces Bo's files`, async () => {
        for (const name of ["events.jsonl", "events.jsonl.anchor.json"]) {
          rmSync(ana, { recursive: true });
          mkdirSync(ana);
          rmSync(bo, { recursive: true });
          mkdirSync(bo);
          const { log, contracts, repair } = await modules();
          const scope = contracts.createMemoryScopeRef({
            id: "scope-a",
            scope: "agent",
            orgId: "acme",
            agentId: "a",
          });
          const file = path.join(ana, "events.jsonl");
          const own = log.createMemoryEventLog({ filePath: file, fsync: false });
          for (const text of ["one", "two", "three"])
            own.append({ kind: "claim", scope, producer, content: { text } });
          writeFileSync(file, readFileSync(file, "utf8").replace('"three"', '"THREE"')); // the third event no longer matches its hash
          writeFileSync(path.join(bo, name), "Bo's file\n");
          const at = whereabouts();
          seam.hits = 0;
          exchangeInside(name, back);
          let ok = true;
          try {
            repair.repairMemoryEventLog({ filePath: file, fsync: false });
          } catch {
            ok = false;
          }
          seam.exchange = undefined;
          expect(seam.hits, name).toBe(1);
          expect(files(at().bo), name).toEqual({ [name]: "Bo's file\n" });
          expect(ok, name).toBe(back);
        }
      });
    }

    it("a move of a damaged sidecar out of the way stays in the store's own directory", async () => {
      const { memory } = loaded;
      const store = new memory.FileMemoryStore(path.join(ana, "memory.json"), {
        embedder: null,
        selector: null,
        encryption: false,
        readLog: false,
        lockTimeoutMs: 250,
      } as never);
      await store.put({ ...record, content: "Ana's first entry" });
      writeFileSync(path.join(ana, "memory.json.tombstones.json"), "Ana's damaged sidecar {");
      writeFileSync(path.join(bo, "bo.txt"), "Bo\n");
      const at = whereabouts();
      exchangeInside(/^memory\.json\.tombstones\.json\.damaged-/, true);
      await store.put({ ...record, content: "Ana's second entry" }).catch(() => undefined);
      seam.exchange = undefined;
      expect(seam.hits).toBe(1);
      expect(files(at().bo)).toEqual({ "bo.txt": "Bo\n" });
    });

    it("a new store key is linked into the store's own directory only", async () => {
      const { memory } = loaded;
      const store = new memory.FileMemoryStore(path.join(ana, "memory.json"), {
        embedder: null,
        selector: null,
        encryption: true,
        readLog: false,
        lockTimeoutMs: 250,
      } as never);
      const at = whereabouts();
      exchangeInside(/key$/, true);
      await store.put({ ...record, content: "Ana's first entry" }).catch(() => undefined);
      seam.exchange = undefined;
      expect(seam.hits).toBe(1);
      expect(files(at().bo)).toEqual({});
    });

    it("the directory is flushed after the rename, and it is the store's own", async () => {
      const { log, contracts, write } = loaded;
      const scope = contracts.createMemoryScopeRef({
        id: "scope-a",
        scope: "agent",
        orgId: "acme",
        agentId: "a",
      });
      const own = log.createMemoryEventLog({ filePath: path.join(ana, "events.jsonl") });
      seam.synced = [];
      own.append({ kind: "claim", scope, producer, content: { text: "one" } });
      expect(seam.synced.at(-1)).toBe(ana);
      seam.synced = [];
      write.writeStoreFileSync(path.join(ana, "side.json"), "new\n");
      expect(seam.synced.map((each) => (each === ana ? "directory" : "file"))).toEqual([
        "file",
        "directory",
      ]);
    });
  },
);

describe.skipIf(process.platform !== "linux")(
  "a read of a store whose directory was exchanged",
  () => {
    const options = {
      embedder: null,
      selector: null,
      encryption: false,
      readLog: false,
      lockTimeoutMs: 250,
    } as never;
    /** Ana's store with two entries, the second written by another store object so that the first has to read the file again; Bo's store beside it. */
    async function twoStores(): Promise<InstanceType<Modules["memory"]["FileMemoryStore"]>> {
      const { memory } = loaded;
      await new memory.FileMemoryStore(path.join(bo, "memory.json"), options).put({
        ...record,
        content: "Bo's private entry",
      });
      const own = new memory.FileMemoryStore(path.join(ana, "memory.json"), options);
      await own.put({ ...record, content: "Ana's first entry" });
      await new memory.FileMemoryStore(path.join(ana, "memory.json"), options).put({
        ...record,
        content: "Ana's second entry",
      });
      return own;
    }

    it("document store put: Bo's records do not come into Ana's document, and none of hers is lost", async () => {
      const own = await twoStores();
      const before = files(bo);
      // The put reads the document more than once; each read gets its own run with the exchange around it.
      for (let turn = 0; turn < 3; turn += 1) {
        let seen = 0;
        seam.around = {
          a: ana,
          b: bo,
          back: true,
          match: (call, name) => call === "open" && name === "memory.json" && seen++ === turn,
        };
        await own.put({ ...record, content: `Ana's entry ${turn}` }).catch(() => undefined);
        seam.around = undefined;
        expect(files(bo)).toEqual(before);
        const now = files(ana)["memory.json"]!;
        expect(now).not.toContain("Bo's private entry");
        for (const text of ["Ana's first entry", "Ana's second entry"]) expect(now).toContain(text);
      }
      expect(seam.hits).toBeGreaterThan(0);
    });

    for (const off of [false, true]) {
      it(`document store reads: Bo's records are never returned${off ? " (without /proc/self/fd)" : ""}`, async () => {
        seam.procOff = off;
        const own = await twoStores();
        exchangeNow();
        for (const read of [
          () => own.search({ text: "entry", scope: "workspace", workspaceId: "w" }),
          () => own.list(),
          () => own.exportSnapshot({ includeOperations: true }),
        ]) {
          const answer = await read().then(
            (value) => JSON.stringify(value),
            (error: { code?: string }) => `refused ${error.code}`,
          );
          expect(answer).not.toContain("Bo's private entry");
        }
        await expect(
          new loaded.memory.FileMemoryStore(path.join(bo, "memory.json"), options).list(),
        ).resolves.toHaveLength(2); // Ana's own store, at the path it has now
        exchangeNow();
        expect(JSON.stringify(await own.list())).toContain("Ana's second entry");
      });
    }

    it("event log: a log stays in its own directory after another one is opened over Bo's, which took its path", () => {
      const { log, contracts } = loaded;
      const scope = contracts.createMemoryScopeRef({
        id: "scope-a",
        scope: "agent",
        orgId: "acme",
        agentId: "a",
      });
      const file = path.join(ana, "events.jsonl");
      const own = log.createMemoryEventLog({ filePath: file, fsync: false });
      own.append({ kind: "claim", scope, producer, content: { text: "Ana's event" } });
      log
        .createMemoryEventLog({ filePath: path.join(bo, "events.jsonl"), fsync: false })
        .append({ kind: "claim", scope, producer, content: { text: "Bo's event" } });
      exchangeNow();
      const bos = log.createMemoryEventLog({ filePath: file, fsync: false }); // opened now: the directory that is there now
      expect(JSON.stringify(bos.list())).toContain("Bo's event");
      const more = (text: string) =>
        ({ kind: "claim", scope, producer, content: { text } }) as const;
      expect(() => own.append(more("Ana's second event"))).toThrow(
        expect.objectContaining({ code: "MEM_STORE_FILE_REFUSED" }) as never,
      );
      bos.append(more("Bo's second event"));
      exchangeNow();
      own.append(more("Ana's third event"));
      expect(() => bos.append(more("Bo's third event"))).toThrow(
        expect.objectContaining({ code: "MEM_STORE_FILE_REFUSED" }) as never,
      );
      expect(readFileSync(file, "utf8")).not.toContain("Bo's");
      expect(readFileSync(path.join(bo, "events.jsonl"), "utf8")).not.toContain("Ana's");
    });

    for (const off of [false, true]) {
      it(`event log: Bo's log is not returned when his directory takes the place of Ana's during the open${off ? " (without /proc/self/fd)" : ""}`, () => {
        seam.procOff = off;
        const { log, contracts } = loaded;
        const scope = contracts.createMemoryScopeRef({
          id: "scope-a",
          scope: "agent",
          orgId: "acme",
          agentId: "a",
        });
        for (const [who, dir] of Object.entries({ Ana: ana, Bo: bo }))
          log
            .createMemoryEventLog({ filePath: path.join(dir, "events.jsonl"), fsync: false })
            .append({ kind: "claim", scope, producer, content: { text: `${who}'s event` } });
        exchangeAround("open", "events.jsonl", false);
        const answer = ((): string => {
          try {
            return JSON.stringify(
              log
                .createMemoryEventLog({ filePath: path.join(ana, "events.jsonl"), readOnly: true })
                .list(),
            );
          } catch (error) {
            return `refused ${(error as { code?: string }).code}`;
          }
        })();
        expect(seam.hits).toBe(1);
        expect(answer).not.toContain("Bo's event");
        expect(answer).toContain(off ? "refused MEM_STORE_FILE_REFUSED" : "Ana's event");
      });
    }
  },
);

describe.skipIf(process.platform !== "linux")("files moved aside or removed beside a store", () => {
  it("a store entry is removed in its own directory, whatever takes the directory's place", async () => {
    const { write } = loaded;
    const calls: Array<readonly [string, string, (file: string) => void]> = [
      ["unlinkStoreFileSync", "unlink", write.unlinkStoreFileSync],
      ["unlinkStoreEntrySync", "unlink", write.unlinkStoreEntrySync],
    ];
    for (const [what, call, run] of calls) {
      writeFileSync(path.join(ana, "old.json"), "Ana's\n");
      writeFileSync(path.join(bo, "old.json"), "Bo's\n");
      seam.hits = 0;
      exchangeAround(call, "old.json", true);
      run(path.join(ana, "old.json"));
      expect(seam.hits, what).toBe(1);
      expect(files(bo), what).toEqual({ "old.json": "Bo's\n" });
      expect(files(ana), what).toEqual({});
    }
  });

  for (const back of [true, false]) {
    const how = back ? "and put back right after it" : "and left exchanged";
    /** Swap the directories around the next open of `name`, run `write`, and return the files of both directories after it. */
    const openedDuring = async (name: string, write: () => unknown) => {
      const at = whereabouts();
      exchangeAround("open", name, back);
      const refused = await (async () => void (await write()))().then(
        () => undefined,
        (error: { readonly code?: string }) => error.code,
      );
      expect(seam.hits).toBe(1);
      return { refused, ana: files(at().ana), bo: files(at().bo) };
    };
    const refusal = back ? undefined : "MEM_STORE_FILE_REFUSED";

    it(`an append, directories exchanged at its open ${how}: nothing is created in or added to Bo's directory`, async () => {
      const { write } = loaded;
      const log = path.join(ana, "log.jsonl");
      write.appendStoreFileSync(path.join(ana, "other.jsonl"), "Ana's\n"); // her directory is known from here on
      const created = await openedDuring("log.jsonl", () =>
        write.appendStoreFileSync(log, "Ana's\n"),
      );
      expect(created.bo).toEqual({});
      expect(created.refused).toBe(refusal);
      if (!back) return;
      expect(created.ana["log.jsonl"]).toBe("Ana's\n");
      writeFileSync(path.join(bo, "log.jsonl"), "Bo's\n");
      seam.hits = 0;
      const added = await openedDuring("log.jsonl", () =>
        write.appendStoreFileSync(log, "Ana's\n"),
      );
      expect(added.bo).toEqual({ "log.jsonl": "Bo's\n" });
      expect(added.ana["log.jsonl"]).toBe("Ana's\nAna's\n");
    });

    it(`the managed memory log, directories exchanged at its open ${how}: no file is created in Bo's directory`, async () => {
      const { createManagedMemoryStore } = await import("./service/store.js");
      const { OMEGA_MEMORY_ADMIN_OP_PROTOCOL } = await import("./service/types.js");
      const folder = path.join(ana, "memory-service");
      mkdirSync(folder);
      const other = path.join(bo, "memory-service");
      mkdirSync(other);
      const store = createManagedMemoryStore({ rootDir: ana });
      seam.around = {
        a: folder,
        b: other,
        back,
        match: (call, name) => call === "open" && name === "grants.jsonl",
      };
      const append = () =>
        store.appendGrantOp({
          protocol: OMEGA_MEMORY_ADMIN_OP_PROTOCOL,
          op: "grant",
          node: "/org/team",
          principalId: "ana",
          rights: ["read"],
          by: "ana",
          at: "2026-12-22T00:00:00.000Z",
        });
      if (back) append();
      else expect(append).toThrow(expect.objectContaining({ code: "MEM_STORE_FILE_REFUSED" }));
      expect(seam.hits).toBe(1);
      expect(files(back ? other : folder)).toEqual({});
    });

    for (const bos of [undefined, "Bo's reads\n"])
      it(`a read log append, directories exchanged at its open ${how}: ${bos === undefined ? "no log is created in Bo's directory" : "Bo's log keeps its bytes"}`, async () => {
        const { MemoryReadLogSidecar } = await import("./stores/memory-read-log.js");
        if (bos !== undefined) writeFileSync(path.join(bo, "m.json.reads.jsonl"), bos);
        const own = new MemoryReadLogSidecar(path.join(ana, "m.json.reads.jsonl"), 10);
        await own.entries(); // no log yet
        const at = whereabouts();
        // The first open of an append is its read of the log; the one that writes comes after the directory was checked.
        let opens = 0;
        seam.around = {
          a: ana,
          b: bo,
          back,
          match: (call, name) =>
            call === "open" && name === "m.json.reads.jsonl" && (opens += 1) === 2,
        };
        await own.append({
          at: "2026-12-22T00:00:00.000Z",
          caller: "ana",
          kind: "get",
          ids: ["ana-1"],
        } as never);
        expect(seam.hits).toBe(1);
        expect(files(at().bo)).toEqual(bos === undefined ? {} : { "m.json.reads.jsonl": bos });
        expect(files(at().ana)["m.json.reads.jsonl"]).toContain("ana-1");
      });

    it(`the evaluation cache, directories exchanged at its open ${how}: Bo's cache keeps its bytes`, async () => {
      const { JsonlContentCache } = await import("./eval/content-cache.js");
      const file = path.join(ana, "cache.jsonl");
      const cache = await JsonlContentCache.open<number>(file);
      writeFileSync(path.join(bo, "cache.jsonl"), "Bo's cache\n");
      cache.set("ana", 1);
      const {
        refused,
        ana: anas,
        bo: bos,
      } = await openedDuring("cache.jsonl", () => cache.flush());
      expect(refused).toBeUndefined();
      expect(bos).toEqual({ "cache.jsonl": "Bo's cache\n" });
      expect(anas["cache.jsonl"]).toContain('"ana"');
    });
  }

  it("the evaluation cache stays in the directory it was opened in, and loses no line to a refusal", async () => {
    const { JsonlContentCache } = await import("./eval/content-cache.js");
    const cache = await JsonlContentCache.open<number>(path.join(ana, "cache.jsonl"));
    writeFileSync(path.join(bo, "cache.jsonl"), "Bo's cache\n");
    cache.set("ana", 1);
    exchangeNow();
    await expect(cache.flush()).rejects.toMatchObject({ code: "MEM_STORE_FILE_REFUSED" });
    expect(readFileSync(path.join(ana, "cache.jsonl"), "utf8")).toBe("Bo's cache\n");
    exchangeNow();
    await cache.flush();
    expect(files(ana)).toEqual({ "cache.jsonl": '{"k":"ana","v":1}\n' });
    const many = 700_000; // more than one call takes as arguments
    for (let n = 0; n < many; n += 1) cache.set(`k${n}`, n);
    exchangeNow();
    await expect(cache.flush()).rejects.toMatchObject({ code: "MEM_STORE_FILE_REFUSED" });
    exchangeNow();
    await cache.flush();
    expect(files(ana)["cache.jsonl"]!.split("\n")).toHaveLength(many + 2);
  }, 30_000);

  it("a read log erase does not rewrite the log of another store that was opened over Ana's path", async () => {
    const { MemoryReadLogSidecar } = await import("./stores/memory-read-log.js");
    const { pinStoreFilePath } = await import("./memory-file-durability.js");
    const name = "m.json.reads.jsonl";
    const entry = (id: string) =>
      ({ at: "2026-12-22T00:00:00.000Z", caller: "ana", kind: "get", ids: [id] }) as never;
    pinStoreFilePath(path.join(ana, "m.json"));
    const own = new MemoryReadLogSidecar(path.join(ana, name), 10);
    await own.append(entry("ana-1"));
    writeFileSync(path.join(bo, name), "Bo's reads\n");
    // Her erase has read her log. Bo's store is then opened while his directory is at Ana's path, and the path names it once more as the erase opens the
    // directory to write the new log.
    let step = 0;
    seam.around = {
      a: ana,
      b: bo,
      back: true,
      match: (call, on) => {
        if (step === 0 && call === "open" && on === name) step = 1;
        else if (step === 1 && call === "lstat" && on === "ana") {
          step = 2;
          exchangeNow();
          pinStoreFilePath(path.join(ana, "m.json"));
          exchangeNow();
          step = 3;
        } else if (step === 3 && call === "open" && on === "ana") return true;
        return false;
      },
    };
    await own.erase(new Set(["ana-1"])).catch(() => undefined);
    expect(seam.hits).toBe(1);
    expect(files(bo)).toEqual({ [name]: "Bo's reads\n" });
  });

  it("event log repair: the backup of the log is written beside Ana's log", async () => {
    const { log, contracts, repair } = loaded;
    const scope = contracts.createMemoryScopeRef({
      id: "scope-a",
      scope: "agent",
      orgId: "acme",
      agentId: "a",
    });
    const file = path.join(ana, "events.jsonl");
    const own = log.createMemoryEventLog({ filePath: file, fsync: false });
    for (const text of ["one", "two", "three"])
      own.append({ kind: "claim", scope, producer, content: { text } });
    writeFileSync(file, readFileSync(file, "utf8").replace('"three"', '"THREE"'));
    exchangeAround("copyFile", "events.jsonl", true);
    repair.repairMemoryEventLog({ filePath: file, fsync: false });
    expect(seam.hits).toBe(1);
    expect(files(bo)).toEqual({});
    expect(
      Object.entries(files(ana)).some(
        ([name, text]) => name !== "events.jsonl" && text.includes("THREE"),
      ),
    ).toBe(true);
  });
});

describe.skipIf(process.platform !== "linux")("the vector cache of an event log", () => {
  const cacheName = "events.jsonl.vectors.jsonl";
  const line = (key: string, value: number) => `${JSON.stringify({ k: key, v: [value] })}\n`;
  const openLog = () =>
    loaded.log.createMemoryEventLog({ filePath: path.join(ana, "events.jsonl"), fsync: false });

  for (const when of ["before", "during"])
    it(`the first vector goes nowhere when the directory was exchanged ${when} the write`, () => {
      writeFileSync(path.join(bo, cacheName), "Bo's cache\n");
      const cache = openLog().vectorCache!; // nothing was written through this log yet
      const at = whereabouts();
      if (when === "before") exchangeNow();
      else exchangeAround("lstat", "ana", false); // the first look the write takes at the directory
      cache.put("ana", [1]);
      expect(seam.hits).toBe(when === "before" ? 0 : 1);
      expect(files(at().bo)).toEqual({ [cacheName]: "Bo's cache\n" });
      expect(files(at().ana)).toEqual({});
      expect(cache.get("ana")).toEqual([1]); // recall goes on from memory
      openLog().vectorCache!.put("bo", [2]); // opened now: the directory that is there now
      expect(files(at().bo)).toEqual({ [cacheName]: `Bo's cache\n${line("bo", 2)}` });
    });

  it("a cache opened on its own keeps its first vector in the directory it was opened in", async () => {
    const { createMemoryVectorJsonlStore } = loaded.log;
    const errors: unknown[] = [];
    const cache = createMemoryVectorJsonlStore({
      filePath: path.join(ana, "v.jsonl"),
      onError: (phase, error) => errors.push([phase, (error as { code?: string }).code]),
    });
    exchangeNow();
    cache.put("ana", [1]);
    expect([files(ana), files(bo)]).toEqual([{}, {}]);
    expect(errors).toEqual([["append", "MEM_STORE_FILE_REFUSED"]]);
  });

  for (const back of [true, false])
    it(`a rewrite of the cache, directories exchanged as it opens the directory ${back ? "and put back right after it" : "and left exchanged"}: Bo's cache keeps its bytes`, () => {
      // One line more than the file may hold before the next vector rewrites it.
      let full = "";
      for (let index = 0; index <= 20_000; index += 1) full += line(`k${index}`, index);
      const file = path.join(ana, cacheName);
      writeFileSync(file, full);
      writeFileSync(path.join(bo, cacheName), "Bo's cache\n");
      const cache = openLog().vectorCache!;
      const at = whereabouts();
      seam.around = {
        a: ana,
        b: bo,
        back,
        match: (call, name) =>
          call === "open" && name === "ana" && readFileSync(file, "utf8") === full + line("ana", 1), // its line is added, the rewrite is next
      };
      cache.put("ana", [1]);
      expect(seam.hits).toBe(1);
      expect(files(at().bo)).toEqual({ [cacheName]: "Bo's cache\n" });
      expect(files(at().ana)).toEqual({ [cacheName]: full + line("ana", 1) }); // not rewritten, nothing lost, no temp left
    });

  it("a rewrite of the cache lands in the log's own directory", () => {
    const { createMemoryVectorJsonlStore } = loaded.log;
    const cache = createMemoryVectorJsonlStore({
      filePath: path.join(ana, "v.jsonl"),
      maxEntries: 1,
    });
    cache.put("a", [1]);
    cache.put("b", [2]);
    exchangeInside("v.jsonl", true);
    cache.put("c", [3]);
    expect(seam.hits).toBe(1);
    expect(files(bo)).toEqual({});
    expect(files(ana)).toEqual({ "v.jsonl": line("c", 3) });
  });

  it("a rewrite without /proc/self/fd writes no vector into the directory that took its place", () => {
    seam.procOff = true;
    const { createMemoryVectorJsonlStore } = loaded.log;
    const errors: unknown[] = [];
    const cache = createMemoryVectorJsonlStore({
      filePath: path.join(ana, "v.jsonl"),
      maxEntries: 1,
      onError: (phase, error) => errors.push([phase, (error as { code?: string }).code]),
    });
    cache.put("a", [1]);
    cache.put("b", [2]);
    writeFileSync(path.join(bo, "v.jsonl"), "Bo's cache\n");
    const at = whereabouts();
    exchangeAround("open", /^v\.jsonl\.[0-9a-f]{16}$/, false);
    cache.put("c", [3]);
    expect(seam.hits).toBe(1);
    expect(files(at().bo)).toEqual({ "v.jsonl": "Bo's cache\n" });
    expect(files(at().ana)).toEqual({ "v.jsonl": line("a", 1) + line("b", 2) + line("c", 3) });
    expect(errors).toEqual([["compact", "MEM_STORE_FILE_REFUSED"]]);
  });

  it("the cache is read from the log's own directory", () => {
    writeFileSync(path.join(ana, cacheName), line("ana", 1));
    writeFileSync(path.join(bo, cacheName), line("bo", 2));
    const cache = openLog().vectorCache!;
    exchangeAround("open", cacheName, true);
    expect(cache.get("bo")).toBeUndefined();
    expect(cache.get("ana")).toEqual([1]);
    expect(seam.hits).toBe(1);
  });
});

describe.skipIf(process.platform !== "linux")("without a usable /proc/self/fd", () => {
  for (const kind of ["missing", "a stand-in that answers for another directory"] as const)
    it(`a normal save, erase and replace work (${kind})`, async () => {
      if (kind === "missing") seam.procOff = true;
      else seam.procOther = true;
      const { log, contracts, memory, write, lock } = loaded;
      const scope = contracts.createMemoryScopeRef({
        id: "scope-a",
        scope: "agent",
        orgId: "acme",
        agentId: "a",
      });
      const own = log.createMemoryEventLog({ filePath: path.join(ana, "events.jsonl") });
      const target = own.append({ kind: "claim", scope, producer, content: { text: "CANARY_1" } });
      own.erase(target.id, { reason: "subject erasure", producer });
      expect(own.verifyChain().ok).toBe(true);
      const store = new memory.FileMemoryStore(path.join(ana, "memory.json"), {
        embedder: null,
        selector: null,
        encryption: false,
        readLog: false,
      } as never);
      await store.put({ ...record, content: "Ana's entry" });
      write.writeStoreFileSync(path.join(ana, "a.json"), "a\n");
      await write.writeStoreFile(path.join(ana, "b.json"), "b\n");
      await lock.writeFileAtomically(path.join(ana, "c.json"), "c\n");
      const now = files(ana);
      expect(now["events.jsonl"]).not.toContain("CANARY_1");
      expect(now["memory.json"]).toContain("Ana's entry");
      expect([now["a.json"], now["b.json"], now["c.json"]]).toEqual(["a\n", "b\n", "c\n"]);
    });

  it("appends work, and none reaches a log of the directory that took the place of the store's", async () => {
    const { MemoryReadLogSidecar } = await import("./stores/memory-read-log.js");
    const { write } = loaded;
    seam.procOff = true;
    const [log, reads] = ["log.jsonl", "m.json.reads.jsonl"];
    const entry = (id: string) =>
      ({ at: "2026-12-22T00:00:00.000Z", caller: "ana", kind: "get", ids: [id] }) as never;
    for (const back of [true, false]) {
      const own = new MemoryReadLogSidecar(path.join(ana, reads), 10);
      await own.entries(); // no log yet
      for (const name of [log, reads]) writeFileSync(path.join(bo, name), "Bo's\n");
      const at = whereabouts();
      let opens = 0;
      seam.around = {
        a: ana,
        b: bo,
        back,
        match: (call, name) => call === "open" && name === reads && (opens += 1) === 2,
      };
      seam.hits = 0;
      await own.append(entry("ana-1"));
      expect(seam.hits).toBe(1);
      expect(files(at().bo)).toEqual({ [log]: "Bo's\n", [reads]: "Bo's\n" });
      if (!back) exchangeNow();
      await own.append(entry("ana-2"));
      expect(readFileSync(path.join(ana, reads), "utf8")).toContain("ana-2");
      write.appendStoreFileSync(path.join(ana, log), "Ana's\n");
      await write.appendStoreFile(path.join(ana, log), "Ana's\n");
      expect(readFileSync(path.join(ana, log), "utf8")).toBe("Ana's\nAna's\n");
      for (const name of [log, reads]) rmSync(path.join(ana, name));
    }
  });

  it("a read log erase writes none of the log into the directory that took its place", async () => {
    const { MemoryReadLogSidecar } = await import("./stores/memory-read-log.js");
    seam.procOff = true;
    const name = "m.json.reads.jsonl";
    const entry = (id: string) =>
      ({ at: "2026-12-22T00:00:00.000Z", caller: "ana", kind: "get", ids: [id] }) as never;
    const own = new MemoryReadLogSidecar(path.join(ana, name), 10);
    await own.append(entry("ana-1"));
    await own.append(entry("ana-2"));
    writeFileSync(path.join(bo, name), "Bo's reads\n");
    exchangeAround("open", /^m\.json\.reads\.jsonl\.[0-9a-f]{16}$/, true);
    await own.erase(new Set(["ana-1"]));
    expect(seam.hits).toBe(1);
    const { [name]: bos, ...left } = files(bo);
    expect(bos).toBe("Bo's reads\n");
    expect(Object.values(left)).toEqual([""]); // the temp of the refused rewrite, empty; the second try landed in Ana's log
    expect(files(ana)[name]).toContain("ana-2");
    expect(files(ana)[name]).not.toContain("ana-1");
  });

  for (const back of [true, false]) {
    it(`a replace that landed in the other directory is not reported as saved (${back ? "put back" : "left exchanged"})`, async () => {
      seam.procOff = true;
      const { log, contracts, memory, write, lock } = loaded;
      const scope = contracts.createMemoryScopeRef({
        id: "scope-a",
        scope: "agent",
        orgId: "acme",
        agentId: "a",
      });
      const own = log.createMemoryEventLog({
        filePath: path.join(ana, "events.jsonl"),
        fsync: false,
      });
      const target = own.append({ kind: "claim", scope, producer, content: { text: "CANARY_1" } });
      const store = new memory.FileMemoryStore(path.join(ana, "memory.json"), {
        embedder: null,
        selector: null,
        encryption: false,
        readLog: false,
        lockTimeoutMs: 250,
      } as never);
      await store.put({ ...record, content: "Ana's first entry" });
      const reset = (): void => {
        if (statSync(ana).ino !== inode) {
          rmSync(path.join(top, "t"), { recursive: true, force: true });
          swapBack();
        }
      };
      const inode = statSync(ana).ino;
      const swapBack = (): void => {
        seam.exchange = undefined;
        const fsRename = (from: string, to: string): void => {
          rename(from, to);
        };
        fsRename(ana, path.join(top, "t"));
        fsRename(bo, ana);
        fsRename(path.join(top, "t"), bo);
      };
      const { renameSync: rename } = await import("node:fs");
      const calls: Array<readonly [string, string, () => unknown]> = [
        [
          "erase",
          "events.jsonl",
          () => own.erase(target.id, { reason: "subject erasure", producer }),
        ],
        ["put", "memory.json", () => store.put({ ...record, content: "Ana's second entry" })],
        [
          "writeStoreFileSync",
          "a.json",
          () => write.writeStoreFileSync(path.join(ana, "a.json"), "a\n"),
        ],
        ["writeStoreFile", "b.json", () => write.writeStoreFile(path.join(ana, "b.json"), "b\n")],
        [
          "writeFileAtomically",
          "c.json",
          () => lock.writeFileAtomically(path.join(ana, "c.json"), "c\n"),
        ],
      ];
      for (const [what, name, run] of calls) {
        seam.hits = 0;
        exchangeInside(name, back);
        let refused = false;
        try {
          await run();
        } catch {
          refused = true;
        }
        seam.exchange = undefined;
        expect(seam.hits, what).toBe(1);
        expect(refused, what).toBe(true);
        reset();
      }
    });
  }
});

describe.skipIf(process.platform !== "linux")(
  "the stores that keep a file outside a record store's root",
  () => {
    for (const store of PINNED_STORES) {
      for (const back of [true, false])
        it(`${store.name}: a save does not replace Bo's file (${back ? "put back" : "left exchanged"})`, async () => {
          await (await store.open(bo)).write("same"); // the same name in both directories, also where the content gives the name
          const own = await store.open(ana);
          await own.write("same");
          await own.write("ana-1");
          const bos = treeOf(bo);
          const at = whereabouts();
          seam.exchange = { a: ana, b: bo, back, match: (to) => store.isData(path.basename(to)) };
          const outcome = await own.write("same").then(
            () => "saved",
            () => "refused",
          );
          seam.exchange = undefined;
          expect(seam.hits).toBe(1);
          expect(treeOf(at().bo)).toEqual(bos);
          expect(outcome).toBe(back ? "saved" : "refused");
          expect(Object.keys(treeOf(at().ana)).filter((name) => /\.tmp$/.test(name))).toEqual([]);
          if (!back) exchangeNow();
          expect(await own.read()).toContain("ana-1");
        });

      it(`${store.name}: a read does not return Bo's data`, async () => {
        await (await store.open(bo)).write("bo-1");
        const own = await store.open(ana);
        await own.write("ana-1");
        seam.around = {
          a: ana,
          b: bo,
          back: true,
          match: (call, name) => (call === "open" || call === "readFile") && store.isData(name),
        };
        const answer = await own.read().catch(() => "refused");
        seam.around = undefined;
        expect(seam.hits).toBe(1);
        expect(answer).not.toContain("bo-1");
      });
    }

    it("media vault: an erase does not overwrite or remove Bo's copy of the same image", async () => {
      const { FileSystemMediaVault } = await import("./multimodal/vault.js");
      const tenant = mediaTenant("acme");
      for (const [call, kind] of [
        ["open", ".blob"],
        ["unlink", ".blob"],
        ["open", ".meta.json"],
        ["unlink", ".meta.json"],
      ] as const) {
        await new FileSystemMediaVault(bo).put({ tenant, bytes: media("same") });
        const vault = new FileSystemMediaVault(ana);
        const { artifactRef } = await vault.put({ tenant, bytes: media("same") });
        const bos = treeOf(bo);
        seam.hits = 0;
        seam.around = {
          a: ana,
          b: bo,
          back: true,
          match: (made, name) => made === call && name.endsWith(kind),
        };
        expect(await vault.eraseArtifact(artifactRef, tenant)).toBe(true);
        seam.around = undefined;
        expect(seam.hits, `${call} ${kind}`).toBe(1);
        expect(treeOf(bo), `${call} ${kind}`).toEqual(bos);
        expect(treeOf(ana), `${call} ${kind}`).toEqual({});
      }
    });

    it("media vault: a put ends with an error when the vault's directory is removed while it makes the tenant's folder", async () => {
      const { FileSystemMediaVault } = await import("./multimodal/vault.js");
      const tenant = mediaTenant("acme");
      for (const off of [false, true])
        for (const at of [/^acme$/, /^_no_ws$/, /^[0-9a-f]{24}$/]) {
          seam.procOff = off;
          const root = path.join(ana, "vault");
          const vault = new FileSystemMediaVault(root);
          let removed = 0;
          seam.beforeMkdir = (name) => {
            if (removed > 0 || !at.test(name)) return;
            removed += 1;
            rmSync(root, { recursive: true });
          };
          await expect(
            vault.put({ tenant, bytes: media("one") }),
            `${at}${off ? ", by path" : ""}`,
          ).rejects.toMatchObject({ code: "ENOENT" });
          seam.beforeMkdir = undefined;
          expect(removed).toBe(1);
        }
    }, 20_000);

    it("FAISS sidecar: a damaged file is moved aside in its own directory", async () => {
      await (await openFaiss(bo)).put(faissRecord("bo-1"));
      const own = await openFaiss(ana);
      writeFileSync(path.join(ana, "faiss.json"), "damaged {");
      const bos = files(bo);
      exchangeInside(/\.corrupt-/, true);
      await expect(own.list()).rejects.toMatchObject({ name: "FaissSidecarCorruptError" });
      seam.exchange = undefined;
      expect(seam.hits).toBe(1);
      expect(files(bo)).toEqual(bos);
      expect(Object.values(files(ana))).toEqual(["damaged {"]);
    });

    it("embedded graph database: the rebuilt database replaces the store's own file only", async () => {
      const { KuzuLocalMemoryStore } = await import("./backends/memory-kuzu-local.js");
      const open = (directory: string) =>
        KuzuLocalMemoryStore.open(path.join(directory, "graph.db"), {
          loadModule: fakeKuzu().loadModule,
          embedder: null,
        });
      await (await open(bo)).put(faissRecord("bo-1"));
      const own = await open(ana);
      const first = await own.put(faissRecord("ana-1"));
      await own.put(faissRecord("ana-2"));
      const bos = files(bo);
      exchangeInside("graph.db", true);
      await own.delete(first.id);
      seam.exchange = undefined;
      expect(seam.hits).toBe(1);
      expect(files(bo)).toEqual(bos);
      expect((await own.list()).map((each) => each.content)).toEqual(["ana-2"]);
      expect(Object.keys(files(ana))).toEqual(["graph.db"]);
    });

    it("document store: a save takes and releases the turn in its own directory, and leaves Bo's turn alone", async () => {
      const { memory } = loaded;
      const store = new memory.FileMemoryStore(path.join(ana, "memory.json"), {
        embedder: null,
        selector: null,
        encryption: false,
        readLog: false,
        lockTimeoutMs: 250,
      } as never);
      await store.put({ ...record, content: "Ana's first entry" });
      const turn = "memory.json.selection-dispatch.lock";
      symlinkSync("another process", path.join(bo, turn));
      const at = whereabouts();
      exchangeInside("memory.json", false);
      await store.put({ ...record, content: "Ana's second entry" }).catch(() => undefined);
      seam.exchange = undefined;
      expect(seam.hits).toBe(1);
      expect(readdirSync(at().bo)).toEqual([turn]);
      expect(readdirSync(at().ana)).not.toContain(turn);
    });
  },
);

describe.skipIf(process.platform !== "linux")("those stores without a usable /proc/self/fd", () => {
  for (const store of PINNED_STORES) {
    it(`${store.name}: saves and reads work, and another directory at the path is refused`, async () => {
      seam.procOff = true;
      const own = await store.open(ana);
      await own.write("ana-1");
      await own.write("ana-2");
      expect(await own.read()).toContain("ana-1");
      await (await store.open(bo)).write("bo-1");
      const bos = treeOf(bo);
      exchangeNow();
      const refused = { code: "MEM_STORE_FILE_REFUSED" };
      await expect(own.write("ana-3")).rejects.toMatchObject(refused);
      await expect(own.read()).rejects.toMatchObject(refused);
      expect(treeOf(ana)).toEqual(bos);
    });

    for (const back of [true, false])
      it(`${store.name}: a save that landed in the other directory is not reported as saved (${back ? "put back" : "left exchanged"})`, async () => {
        seam.procOff = true;
        const own = await store.open(ana);
        await own.write("same");
        seam.exchange = { a: ana, b: bo, back, match: (to) => store.isData(path.basename(to)) };
        await expect(own.write("same")).rejects.toThrow();
        seam.exchange = undefined;
        expect(seam.hits).toBe(1);
      });
  }
});

describe.skipIf(process.platform !== "linux")("the media vault", () => {
  type Vault = InstanceType<typeof import("./multimodal/vault.js").FileSystemMediaVault>;
  type Meta = Awaited<ReturnType<Vault["put"]>>;
  const tenantOf = (ownerId: string) => ({ scope: "user" as const, ownerId });
  /** A small PNG; `mark` makes another file. */
  const image = (mark = 0) =>
    new Uint8Array([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      0,
      0,
      0,
      13,
      ...Buffer.from("IHDR"),
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      1,
      8,
      6,
      0,
      0,
      0,
      mark,
    ]);
  const open = async (root: string): Promise<Vault> =>
    new (await import("./multimodal/vault.js")).FileSystemMediaVault(root);
  const folderOf = (root: string, meta: Meta) =>
    path.join(root, "_no_org", "_no_ws", meta.artifactRef.split(":")[1]!);

  /**
   * Ana's and Bo's copies of one image, each named by the record "r1": in two vaults that both serve the same tenant ("roots"), or in the folders of two
   * tenants of one vault ("tenant folders"). `a` and `b` are the directories to exchange, `anas` and `bos` the folders with the files.
   */
  async function twoCopies(which: "roots" | "tenant folders") {
    for (const each of [ana, bo]) {
      rmSync(each, { recursive: true, force: true });
      mkdirSync(each);
    }
    const roots = which === "roots";
    const vault = await open(ana);
    const tenant = tenantOf("ana");
    const meta = await vault.put({ tenant, bytes: image(), recordIds: ["r1", "r2"] });
    const bos = await (roots ? await open(bo) : vault).put({
      tenant: roots ? tenant : tenantOf("bo"),
      bytes: image(),
      recordIds: ["r1", "bo"],
    });
    const at = { anas: folderOf(ana, meta), bos: folderOf(roots ? bo : ana, bos) };
    const [a, b] = roots ? [ana, bo] : [at.anas, at.bos];
    const inode = statSync(a).ino;
    /** Put the directories back when a run left them exchanged. */
    const settle = () => {
      if (statSync(a).ino === inode) return;
      renameSync(a, path.join(top, "t"));
      renameSync(b, a);
      renameSync(path.join(top, "t"), b);
    };
    return { vault, tenant, meta, ...at, a, b, settle };
  }

  type Copies = Awaited<ReturnType<typeof twoCopies>>;
  /** Every call that writes or erases; `erases`: success means Ana's two files are gone. */
  const calls: ReadonlyArray<{
    readonly what: string;
    readonly erases?: true;
    readonly run: (c: Copies, vault: Vault) => Promise<unknown>;
  }> = [
    {
      what: "eraseArtifact",
      erases: true,
      run: (c, v) => v.eraseArtifact(c.meta.artifactRef, c.tenant),
    },
    {
      what: "eraseForRecords",
      erases: true,
      run: (c, v) => v.eraseForRecords(["r1", "r2"], c.tenant),
    },
    {
      what: "detachRecords, the last ones",
      erases: true,
      run: (c, v) => v.detachRecords(c.meta.artifactRef, c.tenant, ["r1", "r2"]),
    },
    { what: "detachRecords", run: (c, v) => v.detachRecords(c.meta.artifactRef, c.tenant, ["r1"]) },
    { what: "attachRecords", run: (c, v) => v.attachRecords(c.meta.artifactRef, c.tenant, ["r3"]) },
    { what: "put, a new file", run: (c, v) => v.put({ tenant: c.tenant, bytes: image(1) }) },
    {
      what: "put, the same file",
      run: (c, v) => v.put({ tenant: c.tenant, bytes: image(), recordIds: ["r3"] }),
    },
  ];
  const outcome = (run: Promise<unknown>) =>
    run.then(
      () => "done",
      (error: { readonly code?: string }) => error.code,
    );

  for (const which of ["roots", "tenant folders"] as const)
    for (const back of [true, false])
      for (const off of [false, true])
        it(`directories exchanged around any one call (${which}, ${back ? "put back" : "left exchanged"}${off ? ", without /proc/self/fd" : ""}): Bo's files keep their bytes, and no erase that missed is reported as done`, async () => {
          seam.procOff = off;
          for (const used of [true, false])
            for (const { what, erases, run } of calls) {
              let turn = 0;
              for (let hit = true; hit; turn += 1) {
                const c = await twoCopies(which);
                const before = files(c.bos);
                const vault = used ? c.vault : await open(ana);
                const about = `${what}, call ${turn}${used ? "" : " of a vault not used before"}`;
                let seen = 0;
                seam.hits = 0;
                seam.around = { a: c.a, b: c.b, back, match: () => seen++ === turn };
                const done = await outcome(run(c, vault));
                hit = seam.hits === 1;
                seam.around = undefined;
                c.settle();
                if (done !== "done" && !(off && done === "ENOENT"))
                  expect(done, about).toBe("MEM_STORE_FILE_REFUSED");
                if (done === "done" && erases) expect(files(c.anas), about).toEqual({});
                const after = files(c.bos);
                if (!off || done === "done") expect(after, about).toEqual(before);
                // By path, a refused call can have left an empty file there or have removed one, but it wrote no byte.
                for (const [name, text] of Object.entries(after))
                  expect(["", before[name]], `${about}, ${name}`).toContain(text);
              }
              expect(turn, what).toBeGreaterThan(3); // the exchange reached the calls inside
            }
        }, 60_000);

  for (const which of ["roots", "tenant folders"] as const)
    it(`directories exchanged before the first use of a vault that is open (${which}): every call is refused`, async () => {
      for (const { what, run } of [
        ...calls,
        { what: "get", run: (c: Copies, v: Vault) => v.get(c.meta.artifactRef, c.tenant) },
        { what: "head", run: (c: Copies, v: Vault) => v.head(c.meta.artifactRef, c.tenant) },
        { what: "list", run: (c: Copies, v: Vault) => v.list(c.tenant) },
      ]) {
        const c = await twoCopies(which);
        const before = [files(c.anas), files(c.bos)];
        const unused = await open(ana);
        const swap = () => {
          renameSync(c.a, path.join(top, "t"));
          renameSync(c.b, c.a);
          renameSync(path.join(top, "t"), c.b);
        };
        swap();
        expect(await outcome(run(c, unused)), what).toBe("MEM_STORE_FILE_REFUSED");
        swap();
        expect([files(c.anas), files(c.bos)], what).toEqual(before);
        expect(await outcome(run(c, unused)), what).toBe("done"); // back in its place: it works again
      }
    });

  for (const back of [true, false])
    it(`directories exchanged inside the rename that saves a record (${back ? "put back" : "left exchanged"}): Bo's record keeps its bytes`, async () => {
      const c = await twoCopies("roots");
      const before = files(c.bos);
      seam.hits = 0;
      exchangeInside(/\.meta\.json$/, back);
      await c.vault.attachRecords(c.meta.artifactRef, c.tenant, ["r3"]);
      expect(seam.hits).toBe(1);
      seam.exchange = undefined;
      c.settle();
      expect(files(c.bos)).toEqual(before);
      expect((await c.vault.head(c.meta.artifactRef, c.tenant))?.recordIds).toEqual([
        "r1",
        "r2",
        "r3",
      ]);
    });

  for (const back of [true, false])
    for (const off of [false, true])
      it(`a tenant's first put, its new folder exchanged around any one call (${back ? "put back" : "left exchanged"}${off ? ", without /proc/self/fd" : ""}): nothing is written to Bo's folder, and it is not taken for Ana's`, async () => {
        seam.procOff = off;
        const [tenant, others] = [tenantOf("ana"), tenantOf("bo")];
        const elsewhere = folderOf(ana, await (await open(bo)).put({ tenant, bytes: image() }));
        let turn = 0;
        for (let hit = true; hit; turn += 1) {
          rmSync(ana, { recursive: true });
          const vault = await open(ana);
          const bos = folderOf(
            ana,
            await vault.put({ tenant: others, bytes: image(), recordIds: ["bo"] }),
          );
          const before = files(bos);
          const about = `call ${turn} after the folder was made`;
          let seen = 0;
          seam.hits = 0;
          seam.around = {
            a: elsewhere,
            b: bos,
            back,
            match: () => existsSync(elsewhere) && seen++ === turn,
          };
          const done = await outcome(vault.put({ tenant, bytes: image(1), recordIds: ["ana"] }));
          hit = seam.hits === 1;
          seam.around = undefined;
          if (!off && turn === 0) expect(done, about).toBe("MEM_STORE_FILE_REFUSED");
          if (done !== "done" && !(off && done === "ENOENT"))
            expect(done, about).toBe("MEM_STORE_FILE_REFUSED");
          if (hit && !back) {
            // Still exchanged: Ana's calls neither show nor erase what is Bo's.
            expect(await outcome(vault.list(tenant)), about).not.toBe("done");
            expect(await outcome(vault.eraseForRecords(["bo"], tenant)), about).not.toBe("done");
            renameSync(elsewhere, path.join(top, "t"));
            renameSync(bos, elsewhere);
            renameSync(path.join(top, "t"), bos);
          }
          const after = files(bos);
          if (!off || done === "done") expect(after, about).toEqual(before);
          for (const [name, text] of Object.entries(after))
            expect(["", before[name]], `${about}, ${name}`).toContain(text);
          await vault.put({ tenant, bytes: image(1), recordIds: ["ana"] }); // back in its place: it works
          expect(
            (await vault.list(tenant)).map((meta) => meta.recordIds),
            about,
          ).toEqual([["ana"]]);
        }
        expect(turn).toBeGreaterThan(5);
      }, 60_000);

  it("a tenant's folder that changes places while its records are looked at is not taken for Ana's, without /proc/self/fd", async () => {
    seam.procOff = true;
    const [tenant, vault] = [tenantOf("ana"), await open(ana)];
    const bos = folderOf(ana, await vault.put({ tenant: tenantOf("bo"), bytes: image() }));
    const anas = folderOf(ana, await (await open(bo)).put({ tenant, bytes: image() }));
    const before = files(bos);
    mkdirSync(`${anas}.new`);
    renameSync(bos, anas); // Bo's folder is at Ana's path until the look at its records
    renameSync(`${anas}.new`, bos);
    seam.around = { a: anas, b: bos, back: false, match: (call) => call === "opendir" };
    expect(await outcome(vault.put({ tenant, bytes: image(1) }))).toBe("MEM_STORE_FILE_REFUSED");
    expect(seam.hits).toBe(1);
    await vault.put({ tenant, bytes: image(1) });
    expect(Object.keys(files(anas))).toHaveLength(2);
    expect(files(bos)).toEqual(before);
  });

  for (const kind of ["record", "blob"] as const)
    for (const back of [true, false])
      for (const off of [false, true])
        it(`another process replaces the ${kind} around any one call (${back ? "and once more" : "once"}${off ? ", without /proc/self/fd" : ""}): no directory moved, so every call works`, async () => {
          seam.procOff = off;
          const reads: typeof calls = [
            { what: "get", run: (c, v) => v.get(c.meta.artifactRef, c.tenant) },
            { what: "list", run: (c, v) => v.list(c.tenant) },
          ];
          let reached = 0;
          for (const { what, erases, run } of [...calls, ...reads]) {
            let turn = 0;
            for (let hit = true; hit; turn += 1) {
              const c = await twoCopies("roots");
              const file = path.join(
                c.anas,
                `${c.meta.sha256}${kind === "record" ? ".meta.json" : ".blob"}`,
              );
              const newer = path.join(c.anas, "newer");
              writeFileSync(newer, readFileSync(file));
              let seen = 0;
              seam.hits = 0;
              seam.around = {
                a: file,
                b: newer,
                back,
                match: (call) =>
                  existsSync(file) && !(back && call === "unlink") && seen++ === turn,
              };
              expect(await outcome(run(c, c.vault)), `${what}, call ${turn}`).toBe("done");
              hit = seam.hits === 1;
              seam.around = undefined;
              if (erases && !back)
                expect(Object.keys(files(c.anas)), `${what}, call ${turn}`).toEqual(["newer"]);
            }
            reached += turn - 1;
          }
          expect(reached).toBeGreaterThan(5);
        }, 60_000);

  for (const bos of ["a folder", "no folder"] as const)
    it(`directories exchanged around the open of a tenant's folder, without /proc/self/fd (Bo has ${bos}): only Ana's folder is used`, async () => {
      seam.procOff = true;
      const c = await twoCopies("roots");
      if (bos === "no folder") rmSync(c.bos, { recursive: true });
      const before = bos === "a folder" && files(c.bos);
      const unused = await open(ana);
      const erase = () => unused.eraseArtifact(c.meta.artifactRef, c.tenant);
      exchangeAround("open", ".", true);
      // Another folder was opened: refused. None was found: the vault looks again, because another process may just have made it.
      if (bos === "a folder")
        await expect(erase()).rejects.toMatchObject({ code: "MEM_STORE_FILE_REFUSED" });
      expect(await erase()).toBe(true);
      expect(seam.hits).toBe(1);
      expect(files(c.anas)).toEqual({});
      if (bos === "a folder") expect(files(c.bos)).toEqual(before);
    });

  /** The tenant folders, and the files in them, that this process holds open. */
  const held = () =>
    readdirSync("/proc/self/fd").flatMap((fd) => {
      try {
        const at = readlinkSync(`/proc/self/fd/${fd}`);
        return at.startsWith(`${top}${path.sep}`) && at.includes("_no_ws") ? [at] : [];
      } catch {
        return []; // the descriptor of this listing
      }
    });
  /** Give the folder another number, as a network mount or an overlay does once it dropped the folder from its cache. */
  const renumber = (folder: string) => {
    cpSync(folder, `${folder}.new`, { recursive: true });
    renameSync(folder, path.join(top, path.basename(folder)));
    renameSync(`${folder}.new`, folder);
  };

  for (const off of [false, true])
    it(`another process saves the same file right after a save or an erase, and its file gets the number of the one just gone${off ? " (without /proc/self/fd)" : ""}: every call works`, async () => {
      seam.procOff = off;
      const c = await twoCopies("roots");
      const png = { tenant: c.tenant, bytes: image() };
      let given = 0;
      /** Save `name` again as another process does, once, right after the call that changed it. */
      const savedAgain = async (suffix: string, run: () => Promise<unknown>) => {
        const name = readdirSync(c.anas).find((each) => each.endsWith(suffix))!;
        const file = path.join(c.anas, name);
        const { ino } = statSync(file);
        const text = readFileSync(file);
        let ran = false;
        seam.after = (changed) => {
          if (changed !== name || ran) return;
          ran = true;
          writeFileSync(`${file}.second`, text);
          if (statSync(`${file}.second`).ino === ino) given += 1;
          renameSync(`${file}.second`, file);
        };
        expect(await outcome(run())).toBe("done");
        seam.after = undefined;
        expect(ran).toBe(true);
      };
      for (let n = 0; n < 20; n += 1) {
        const vault = n % 2 === 0 ? c.vault : await open(ana);
        await savedAgain(".meta.json", () =>
          vault.attachRecords(c.meta.artifactRef, c.tenant, ["r3"]),
        );
        await savedAgain(".meta.json", () =>
          vault.detachRecords(c.meta.artifactRef, c.tenant, ["r1"]),
        );
        await savedAgain(".meta.json", () => vault.put({ ...png, recordIds: ["r1"] }));
        await savedAgain(".blob", () => c.vault.eraseArtifact(c.meta.artifactRef, c.tenant));
        await c.vault.put({ ...png, recordIds: ["r1", "r2"] });
      }
      // The normal route does not look at numbers. By path the old file is held open, so its number is not given away.
      const ext4 = statfsSync(top).type === 0xef53;
      if (off) expect(given).toBe(0);
      else if (ext4) expect(given).toBeGreaterThan(0);
      seam.procOff = false;
      expect(held().filter((at) => at !== c.anas && at !== c.bos)).toEqual([]); // no file is still open
    });

  it("a tenant folder is remembered only while it is held open, 64 directories in the process: where folder numbers do not last, no tenant is locked out", async () => {
    const vault = await open(ana);
    const metas: Meta[] = [];
    for (let n = 0; n < 70; n += 1) {
      metas.push(await vault.put({ tenant: tenantOf(`u${n}`), bytes: image(), recordIds: ["r"] }));
      if (n === 60) await vault.list(tenantOf("u0")); // used again, so it is not the first to be forgotten
    }
    const folders = metas.map((meta) => folderOf(ana, meta));
    expect(held().sort()).toEqual([folders[0], ...folders.slice(8)].sort()); // the vault's root takes the last place
    renumber(folders[1]!);
    expect((await vault.get(metas[1]!.artifactRef, tenantOf("u1"))).bytes).toEqual(image());
    expect((await vault.eraseForRecords(["r"], tenantOf("u1"))).erasedArtifactRefs).toHaveLength(1);
    renumber(folders[69]!); // still held, so its number stands for it: another folder there is refused
    expect(await outcome(vault.get(metas[69]!.artifactRef, tenantOf("u69")))).toBe(
      "MEM_STORE_FILE_REFUSED",
    );
    for (let n = 0; n < 200; n += 1)
      await (await open(ana)).get(metas[(n % 60) + 2]!.artifactRef, tenantOf(`u${(n % 60) + 2}`));
    // A vault is never closed, so the bound is one for all of them. Folders give way to the roots, but the one used last keeps its place.
    expect(held()).toEqual([folders[(199 % 60) + 2]]);
  });

  it("a tenant folder that was removed and made again is used, and one that is empty is the tenant's own", async () => {
    const [vault, tenant] = [await open(ana), tenantOf("ana")];
    const meta = await vault.put({ tenant, bytes: image(), recordIds: ["r1"] });
    const folder = folderOf(ana, meta);
    cpSync(folder, path.join(top, "backup"), { recursive: true });
    rmSync(folder, { recursive: true });
    cpSync(path.join(top, "backup"), folder, { recursive: true });
    expect((await vault.get(meta.artifactRef, tenant)).bytes).toEqual(image());
    expect((await vault.eraseForRecords(["r1"], tenant)).erasedArtifactRefs).toHaveLength(1);
    expect(files(folder)).toEqual({});
    for (const each of [vault, await open(ana)]) {
      expect(await each.list(tenant)).toEqual([]);
      expect((await each.eraseForRecords(["r1"], tenant)).erasedArtifactRefs).toEqual([]);
      const { artifactRef } = await each.put({ tenant, bytes: image() });
      expect(await each.eraseArtifact(artifactRef, tenant)).toBe(true);
    }
  });

  for (const which of ["the vault's root", "a tenant's folder"] as const)
    it(`${which} that was moved away: an erase does not say that nothing is left, a removed one is nothing left`, async () => {
      const [vault, tenant] = [await open(ana), tenantOf("ana")];
      const meta = await vault.put({ tenant, bytes: image(), recordIds: ["r1"] });
      const at = which === "a tenant's folder" ? folderOf(ana, meta) : ana;
      const refused = {
        code: "MEM_STORE_FILE_REFUSED",
        directory: at,
        message: expect.stringMatching(/Move it back.*open the store again/) as string,
      };
      renameSync(at, path.join(top, "aside"));
      await expect(vault.eraseForRecords(["r1"], tenant)).rejects.toMatchObject(refused);
      await expect(vault.eraseArtifact(meta.artifactRef, tenant)).rejects.toMatchObject(refused);
      expect(await vault.list(tenant)).toEqual([]);
      expect(await (await open(ana)).eraseArtifact(meta.artifactRef, tenant)).toBe(false); // opened again: it starts without that folder
      if (at === ana) rmSync(ana, { recursive: true });
      renameSync(path.join(top, "aside"), at);
      expect((await vault.eraseForRecords(["r1"], tenant)).erasedArtifactRefs).toHaveLength(1);
      rmSync(at, { recursive: true });
      expect((await vault.eraseForRecords(["r1"], tenant)).erasedArtifactRefs).toEqual([]);
      expect(await vault.eraseArtifact(meta.artifactRef, tenant)).toBe(false);
    });

  it("a put whose clock uses the vault for many other tenants stays in its own tenant's folder", async () => {
    const [vault, tenant] = [await open(ana), tenantOf("ana")];
    const others: Array<Promise<Meta>> = [];
    const now = () => {
      for (let n = 0; n < 70; n += 1)
        others.push(vault.put({ tenant: tenantOf(`u${n}`), bytes: image(1) }));
      return "2026-12-23T00:00:00.000Z";
    };
    const meta = await vault.put({ tenant, bytes: image(), now });
    expect(Object.keys(files(folderOf(ana, meta)))).toHaveLength(2);
    for (const other of await Promise.all(others))
      expect(Object.keys(files(folderOf(ana, other)))).toHaveLength(2);
  });

  for (const off of [false, true])
    it(`the vault's root removed while a put makes the tenant's folder${off ? ", without /proc/self/fd" : ""}: the put ends with an error, and the next one works`, async () => {
      seam.procOff = off;
      const [vault, tenant] = [await open(ana), tenantOf("ana")];
      for (const at of ["_no_org", "_no_ws", "the folder"]) {
        let removed = false;
        seam.beforeMkdir = (name) => {
          if (removed || (at === "the folder" ? !/^[0-9a-f]{24}$/.test(name) : name !== at)) return;
          removed = true;
          rmSync(ana, { recursive: true });
        };
        expect(await outcome(vault.put({ tenant, bytes: image() })), at).toBe("ENOENT");
        expect(removed, at).toBe(true);
        expect(await outcome(vault.put({ tenant, bytes: image() })), at).toBe("done");
        rmSync(ana, { recursive: true });
      }
    }, 20_000);

  it("macOS counts two links for a removed directory: it is not taken for one that was moved away", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    seam.procOff = true;
    seam.macLinks = true;
    try {
      const [vault, tenant] = [await open(ana), tenantOf("ana")];
      for (const which of ["root", "folder"]) {
        const meta = await vault.put({ tenant, bytes: image(), recordIds: ["r1"] });
        const at = which === "root" ? ana : folderOf(ana, meta);
        const aside = path.join(top, "aside");
        renameSync(at, aside);
        expect(await outcome(vault.eraseForRecords(["r1"], tenant)), which).toBe(
          "MEM_STORE_FILE_REFUSED",
        );
        renameSync(aside, at);
        cpSync(at, aside, { recursive: true });
        rmSync(at, { recursive: true });
        expect((await vault.eraseForRecords(["r1"], tenant)).erasedArtifactRefs, which).toEqual([]);
        expect(await vault.eraseArtifact(meta.artifactRef, tenant), which).toBe(false);
        if (which === "folder") {
          renameSync(aside, at); // restored: another folder, with the tenant's own files
          expect((await vault.get(meta.artifactRef, tenant)).bytes).toEqual(image());
        } else rmSync(aside, { recursive: true });
      }
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("a file in place of a tenant's folder holds nothing: reads and erases find no files", async () => {
    const [vault, tenant] = [await open(ana), tenantOf("ana")];
    const meta = await vault.put({ tenant, bytes: image(), recordIds: ["r1"] });
    for (const at of [folderOf(ana, meta), path.dirname(folderOf(ana, meta))]) {
      rmSync(at, { recursive: true });
      writeFileSync(at, "");
      await expect(vault.get(meta.artifactRef, tenant)).rejects.toMatchObject({
        code: "MM_ARTIFACT_NOT_FOUND",
      });
      expect(await vault.list(tenant)).toEqual([]);
      expect(await vault.eraseArtifact(meta.artifactRef, tenant)).toBe(false);
    }
  });

  it("a root closed for 64 others is used again where numbers do not last, and refused where they do", async () => {
    const tenant = tenantOf("ana");
    for (const [fileSystem, outcomes] of [
      [0x65735546, ["done", "done"]], // sshfs
      [0x01021994, ["MEM_STORE_FILE_REFUSED", "MEM_STORE_FILE_REFUSED"]], // tmpfs
    ] as const) {
      seam.fileSystem = fileSystem;
      const root = path.join(ana, String(fileSystem));
      const vault = await open(root);
      const meta = await vault.put({ tenant, bytes: image(), recordIds: ["r1"] });
      renumber(root);
      expect(await outcome(vault.get(meta.artifactRef, tenant))).toBe("MEM_STORE_FILE_REFUSED"); // still held
      for (let n = 0; n < 70; n += 1)
        await (await open(path.join(bo, `${fileSystem}-${n}`))).put({ tenant, bytes: image() });
      expect([
        await outcome(vault.get(meta.artifactRef, tenant)),
        await outcome(vault.eraseForRecords(["r1"], tenant)),
      ]).toEqual(outcomes);
    }
  });

  it("a blob that is a link whose target is gone is not there: put stores the file again", async () => {
    const vault = await open(ana);
    const tenant = tenantOf("ana");
    const meta = await vault.put({ tenant, bytes: image(), recordIds: ["r1"] });
    const blob = path.join(folderOf(ana, meta), `${meta.sha256}.blob`);
    rmSync(blob);
    symlinkSync(path.join(top, "gone"), blob);
    expect(await vault.head(meta.artifactRef, tenant)).toBeUndefined();
    await expect(vault.attachRecords(meta.artifactRef, tenant, ["r2"])).rejects.toMatchObject({
      code: "MM_ARTIFACT_NOT_FOUND",
    });
    await vault.put({ tenant, bytes: image() });
    expect((await vault.get(meta.artifactRef, tenant)).bytes).toEqual(image());
  });

  it.skipIf(process.getuid?.() === 0)(
    "a tenant folder that may be written but not listed: a file is stored with its record, and the folder, which cannot be held open, is not remembered",
    async () => {
      const vault = await open(ana);
      const tenant = tenantOf("ana");
      const folder = folderOf(ana, await vault.put({ tenant, bytes: image() }));
      chmodSync(folder, 0o300);
      try {
        const { artifactRef } = await vault.put({ tenant, bytes: image(1), recordIds: ["r1"] });
        expect((await vault.get(artifactRef, tenant)).meta.recordIds).toEqual(["r1"]);
        expect(await vault.eraseArtifact(artifactRef, tenant)).toBe(true);
        const later = await open(ana);
        const kept = await later.put({ tenant, bytes: image() });
        chmodSync(folder, 0o700);
        renumber(folder);
        expect((await later.get(kept.artifactRef, tenant)).bytes).toEqual(image());
      } finally {
        chmodSync(folder, 0o700);
      }
    },
  );

  it("a root and a tenant folder that are links work as before, and a removed root is made again", async () => {
    const link = path.join(top, "vault");
    symlinkSync(ana, link);
    const vault = await open(link);
    expect(vault.rootDir).toBe(link);
    const tenant = tenantOf("ana");
    const { artifactRef, ...meta } = await vault.put({ tenant, bytes: image() });
    const folder = folderOf(ana, { artifactRef, ...meta });
    renameSync(folder, path.join(top, "volume"));
    symlinkSync(path.join(top, "volume"), folder);
    const again = await open(link);
    expect((await again.get(artifactRef, tenant)).bytes).toEqual(image());
    expect(await again.eraseArtifact(artifactRef, tenant)).toBe(true);
    expect(readdirSync(path.join(top, "volume"))).toEqual([]);
    const removed = await open(bo);
    await removed.put({ tenant, bytes: image() });
    rmSync(bo, { recursive: true });
    expect(await removed.eraseArtifact(artifactRef, tenant)).toBe(false);
    expect(await removed.list(tenant)).toEqual([]);
    await removed.put({ tenant, bytes: image() });
    expect(await removed.list(tenant)).toHaveLength(1);
  });

  it("an error names the vault's own path", async () => {
    const vault = await open(ana);
    const tenant = tenantOf("ana");
    const meta = await vault.put({ tenant, bytes: image() });
    const blob = path.join(folderOf(ana, meta), `${meta.sha256}.blob`);
    rmSync(blob);
    mkdirSync(blob);
    await expect(vault.eraseArtifact(meta.artifactRef, tenant)).rejects.toThrow(
      expect.objectContaining({
        code: "EISDIR",
        path: blob,
        message: expect.not.stringContaining("/proc/self/fd") as never,
      }) as never,
    );
  });
});
