/**
 * The file store keeps the ledger in memory between records. These tests attack that copy: it must never hide a
 * change somebody else made to the file, never differ from the file, and never be reached by a caller.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, statfsSync } from "node:fs";
import {
  access,
  chmod,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  stat,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileOmegaAuditLogStore,
  InMemoryOmegaAuditLogStore,
  makeEntry,
  readAuditChainAnchor,
  type OmegaAuditLogEntry,
} from "./audit-log-store.js";
import {
  authorizeOmegaOperation,
  type OmegaOperationAuthorization,
} from "./operation-authorization.js";

/** The real file functions, with a count of the full reads and places where a test makes the disk fail. */
const disk = vi.hoisted(() => ({
  reads: [] as string[],
  syncDirectory: undefined as (() => void) | undefined,
  beforeRename: undefined as (() => void) | undefined,
  afterRename: undefined as ((target: string) => Promise<void>) | undefined,
  frozenStat: undefined as unknown,
  afterRead: undefined as (() => Promise<void>) | undefined,
  steps: [] as string[],
  longestText: undefined as number | undefined,
}));
vi.mock("node:buffer", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:buffer")>();
  const constants = Object.create(real.constants, {
    MAX_STRING_LENGTH: { get: () => disk.longestText ?? real.constants.MAX_STRING_LENGTH },
  }) as typeof real.constants;
  return { ...real, constants };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    readFile: (async (file: string, options: BufferEncoding) => {
      disk.reads.push(String(file));
      const text = await real.readFile(file, options);
      await disk.afterRead?.();
      return text;
    }) as typeof real.readFile,
    rename: async (from: string, to: string) => {
      disk.beforeRename?.();
      await real.rename(from, to);
      disk.steps.push("rename");
      await disk.afterRename?.(to);
    },
    open: async (file: string, flags?: string, mode?: number) => {
      const handle = await real.open(file, flags, mode);
      const isDirectory = (await handle.stat()).isDirectory();
      return new Proxy(handle, {
        get(target, name) {
          if (name === "sync") {
            disk.steps.push(isDirectory ? "sync folder" : "sync file");
            if (isDirectory && disk.syncDirectory) return async () => disk.syncDirectory!();
          }
          if (name === "stat" && disk.frozenStat) return async () => disk.frozenStat;
          const value: unknown = Reflect.get(target, name, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
});

const KEY = Buffer.alloc(32, 7); // Deterministic fixture, not a deployment key.
const AT = { recordedAt: "2026-10-31T00:00:00.000Z" };
const MODES = [
  { name: "unkeyed", key: undefined },
  { name: "keyed", key: KEY },
];
const folders: string[] = [];
const SHARED_MEMORY = "/dev/shm";
/** Node has no memory maps, so that test needs Python, and a file system in memory: Linux has both as a rule. */
const canMapOnTmpfs =
  process.platform === "linux" &&
  existsSync(SHARED_MEMORY) &&
  statfsSync(SHARED_MEMORY).type === 0x01021994 &&
  spawnSync("python3", ["-I", "-c", "import mmap"]).status === 0;

function allow(id: string, metadata?: Record<string, never>): OmegaOperationAuthorization {
  return authorizeOmegaOperation(
    { id, roles: ["admin"] },
    { action: "promote", resource: "release" },
    {
      roles: [{ role: "admin", grants: [{ resource: "*", actions: ["*"] }] }],
      defaultDecision: "deny",
    },
    { at: AT.recordedAt, ...(metadata !== undefined ? { metadata } : {}) },
  );
}

async function ledgerPath(): Promise<string> {
  const folder = await mkdtemp(path.join(tmpdir(), "omega-audit-kept-"));
  folders.push(folder);
  return path.join(folder, "audit.json");
}

const asText = (entries: readonly OmegaAuditLogEntry[]) =>
  `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;
const onDisk = async (file: string) =>
  (JSON.parse(await readFile(file, "utf8")) as { entries: OmegaAuditLogEntry[] }).entries;
const fullReads = (file: string) => disk.reads.filter((name) => name === file).length;

/** Writes into the file as it stands: same file, and with a text of the same length also the same size. */
async function editInPlace(file: string, text: string): Promise<void> {
  const handle = await open(file, "r+");
  await handle.writeFile(text);
  await handle.close();
}

function resetDisk(): void {
  disk.reads.length = 0;
  disk.syncDirectory = disk.beforeRename = disk.afterRename = undefined;
  disk.frozenStat = disk.afterRead = disk.longestText = undefined;
  disk.steps.length = 0;
}
beforeEach(resetDisk);
afterEach(async () => {
  resetDisk();
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

describe("FileOmegaAuditLogStore keeps the ledger in memory", () => {
  it.each(MODES)(
    "reads the whole file for the first record only, and writes the same text as ever ($name)",
    async ({ key }) => {
      const file = await ledgerPath();
      const old: OmegaAuditLogEntry[] = [];
      for (let index = 0; index < 5; index += 1)
        old.push(makeEntry(allow(`old-${index}`), index, AT, old.at(-1)?.hash ?? null, key));
      await writeFile(file, asText(old), "utf8");

      const store = new FileOmegaAuditLogStore(file, key);
      const added = await Promise.all(
        Array.from({ length: 40 }, (_, index) => store.record(allow(`new-${index}`), AT)),
      );
      expect(fullReads(file)).toBe(1);
      expect(await store.list()).toHaveLength(45);
      expect(fullReads(file)).toBe(1);
      expect(await readFile(file, "utf8")).toBe(asText([...old, ...added]));
      expect(await store.verifyChain()).toEqual({ ok: true, length: 45 });
    },
  );

  it("writes nested, empty and non-Latin content byte for byte as one JSON text of the whole ledger", async () => {
    const file = await ledgerPath();
    const store = new FileOmegaAuditLogStore(file, KEY);
    const reference = new InMemoryOmegaAuditLogStore();
    const contents = [
      {},
      { empty: {}, none: [], nil: null },
      { deep: { list: [1, [2, { three: "3" }]] } },
      { text: 'line\nbreak "quoted" \\ \u2028' },
      { text: "\u6771\u4eac \u{1f512} \u0645\u0631\u062d\u0628\u0627" },
      { half: "\ud83d" },
      { end: "\n  ]\n}\n" },
      { long: "x".repeat(200_000) },
      { after: "the buffer grew" },
    ];
    const entries: OmegaAuditLogEntry[] = [];
    for (const [index, content] of contents.entries()) {
      entries.push(
        await store.record(allow(`content-${index}`, content as Record<string, never>), AT),
      );
      expect(await readFile(file, "utf8")).toBe(asText(entries));
      await reference.record(allow(`content-${index}`, content as Record<string, never>), AT);
    }
    expect(await store.list()).toEqual(await new FileOmegaAuditLogStore(file, KEY).list());
    expect((await reference.list()).map((entry) => entry.entryId)).toEqual(
      (await store.list()).map((entry) => entry.entryId),
    );
    expect(await store.verifyChain()).toEqual({ ok: true, length: contents.length });
  });

  it("leaves the time of the file to the file system, whatever the clock of the program says", async () => {
    const file = await ledgerPath();
    const store = new FileOmegaAuditLogStore(file);
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000_000_000.5);
    try {
      for (const id of ["amy", "bob", "cat"]) await store.record(allow(id), AT);
    } finally {
      clock.mockRestore();
    }
    expect((await stat(file)).mtimeMs).toBeGreaterThan(1_700_000_000_000);
    expect(fullReads(file)).toBe(1);
    expect(await store.verifyChain()).toEqual({ ok: true, length: 3 });
  });

  it("syncs the new file before it takes the place of the old one, and the folder after it", async () => {
    const store = new FileOmegaAuditLogStore(await ledgerPath());
    for (const id of ["read in full", "from memory"]) {
      disk.steps.length = 0;
      await store.record(allow(id), AT);
      expect(disk.steps).toEqual(["sync file", "rename", "sync folder"]);
    }
  });

  it("refuses an entry that would make the file too long to read again, and takes one that just fits", async () => {
    const file = await ledgerPath();
    const store = new FileOmegaAuditLogStore(file, KEY);
    const wide = { text: "\u6771\u4eac" } as unknown as Record<string, never>;
    await store.record(allow("amy", wide), AT);
    const one = await readFile(file, "utf8");
    await store.record(allow("bob", wide), AT);
    const two = await readFile(file, "utf8");
    const three = two.length + (two.length - one.length); // In characters, of which the file has fewer than bytes.

    disk.longestText = three - 1;
    await expect(store.record(allow("cat", wide), AT)).rejects.toThrow(/is full.*move the ledger/);
    expect(await readFile(file, "utf8")).toBe(two);
    disk.longestText = undefined;
    await store.record(allow("cat", wide), AT);
    expect(await readFile(file, "utf8")).toHaveLength(three);
    disk.longestText = three + (two.length - one.length);
    await store.record(allow("dan", wide), AT);
    expect(await store.verifyChain()).toEqual({ ok: true, length: 4 });
  });

  it("drops nothing and adds nothing when it takes over an old file without version, chain or valid rows", async () => {
    const file = await ledgerPath();
    const legacy = {
      entryId: "audit-old",
      recordedAt: AT.recordedAt,
      authorization: allow("legacy"),
    };
    await writeFile(file, JSON.stringify([legacy, { not: "an entry" }]), "utf8");
    const store = new FileOmegaAuditLogStore(file);
    const added = [await store.record(allow("a"), AT), await store.record(allow("b"), AT)];
    expect(await readFile(file, "utf8")).toBe(asText([legacy, ...added]));
  });
});

describe("a change somebody else makes between two records", () => {
  const swap = (text: string) => text.replace('"principalId": "bob"', '"principalId": "eve"');
  const changes: {
    name: string;
    change: (file: string, text: string) => Promise<void>;
    chain: "broken" | "whole";
    length: number;
  }[] = [
    {
      name: "an entry edited in place with the same size",
      change: (file, text) => editInPlace(file, swap(text)),
      chain: "broken",
      length: 4,
    },
    {
      name: "an entry edited in place with the same size and the old modification time",
      change: async (file, text) => {
        await delay(30); // The change time of some file systems moves only every few milliseconds.
        const { atimeMs, mtimeMs } = await stat(file);
        await editInPlace(file, swap(text));
        await utimes(file, atimeMs / 1000, mtimeMs / 1000);
      },
      chain: "broken",
      length: 4,
    },
    {
      name: "another file with the same size put in its place",
      change: async (file, text) => {
        await writeFile(`${file}.other`, swap(text));
        await rename(`${file}.other`, file);
      },
      chain: "broken",
      length: 4,
    },
    {
      name: "an entry removed from the middle",
      change: async (file, text) => {
        const entries = (JSON.parse(text) as { entries: OmegaAuditLogEntry[] }).entries;
        await writeFile(file, asText([entries[0]!, entries[2]!]));
      },
      chain: "broken",
      length: 3,
    },
    {
      name: "the newest entry removed",
      change: async (file, text) =>
        writeFile(
          file,
          asText((JSON.parse(text) as { entries: OmegaAuditLogEntry[] }).entries.slice(0, 2)),
        ),
      chain: "broken",
      length: 3,
    },
    {
      name: "a forged entry added",
      change: async (file, text) => {
        const entries = (JSON.parse(text) as { entries: OmegaAuditLogEntry[] }).entries;
        await writeFile(
          file,
          asText([...entries, makeEntry(allow("forged"), 3, AT, entries[2]!.hash)]),
        );
      },
      chain: "broken",
      length: 5,
    },
    { name: "the file deleted", change: (file) => rm(file), chain: "broken", length: 1 },
    {
      name: "the file only touched",
      change: (file) => chmod(file, 0o600),
      chain: "whole",
      length: 4,
    },
  ];

  it.each(changes)(
    "$name: the next record keeps it in the file and verifyChain tells",
    async ({ change, chain, length }) => {
      const file = await ledgerPath();
      const store = new FileOmegaAuditLogStore(file, KEY);
      for (const id of ["amy", "bob", "cat"]) await store.record(allow(id), AT);
      expect(await store.verifyChain()).toEqual({ ok: true, length: 3 });

      await change(file, await readFile(file, "utf8"));
      expect((await store.verifyChain()).ok).toBe(chain === "whole"); // Read from the disk, before any record.
      const found = await onDisk(file).catch(() => []);

      const next = await store.record(allow("dan"), AT);
      expect(await onDisk(file)).toEqual([...found, next]);
      expect((await store.verifyChain()).ok).toBe(chain === "whole");
      expect(await onDisk(file)).toHaveLength(length);

      // The copy taken from the changed file serves the records after it, and still paints nothing over.
      const last = await store.record(allow("eli"), AT);
      expect(await readFile(file, "utf8")).toBe(asText([...found, next, last]));
      expect((await store.verifyChain()).ok).toBe(chain === "whole");
    },
  );

  it("finds an edit of the same size made at once after each record, a hundred times", async () => {
    const file = await ledgerPath();
    const store = new FileOmegaAuditLogStore(file);
    for (let round = 0; round < 100; round += 1) {
      const mark = String(round).padStart(3, "0");
      await store.record(allow(`user-${mark}`), AT);
      const text = await readFile(file, "utf8");
      await editInPlace(
        file,
        text.replace(`"principalId": "user-${mark}"`, `"principalId": "evil-${mark}"`),
      );
    }
    await store.record(allow("last"), AT);
    const names = (await onDisk(file)).map((entry) => entry.authorization.principalId);
    expect(names).toEqual([
      ...Array.from({ length: 100 }, (_, round) => `evil-${String(round).padStart(3, "0")}`),
      "last",
    ]);
  });

  // As a write through a memory map does it on tmpfs. The other edit is far behind the first part that is compared.
  it.each(["bob", "zoe"])(
    "finds an edit of %s that changes neither the size nor any time of the file",
    async (edited) => {
      const file = await ledgerPath();
      const store = new FileOmegaAuditLogStore(file, KEY);
      for (const id of ["amy", "bob"]) await store.record(allow(id), AT);
      const long = { text: "x".repeat(3_000_000) } as unknown as Record<string, never>;
      await store.record(allow("long", long), AT);
      await store.record(allow("zoe"), AT);
      const text = await readFile(file, "utf8");
      const before = await stat(file, { bigint: true });
      await editInPlace(
        file,
        text.replace(`"principalId": "${edited}"`, `"principalId": "${edited[0]}ix"`),
      );

      disk.frozenStat = before;
      const reads = fullReads(file);
      await store.record(allow("next"), AT);
      disk.frozenStat = undefined;
      expect(fullReads(file)).toBe(reads + 1);
      expect((await onDisk(file)).map((entry) => entry.authorization.principalId)).toEqual([
        ...["amy", "bob", "long", "zoe"].map((id) => (id === edited ? `${id[0]}ix` : id)),
        "next",
      ]);
      expect((await store.verifyChain()).ok).toBe(false);
    },
  );

  it.skipIf(!canMapOnTmpfs).each(MODES)(
    "finds an edit through a memory map on a file system in memory ($name)",
    async ({ key }) => {
      const python = `import mmap, sys
with open(sys.argv[1], "r+b") as file, mmap.mmap(file.fileno(), 0) as view:
    at = view.find(b'"bob"')
    view[at:at + 5] = b'"eve"'`;
      const folder = await mkdtemp(path.join(SHARED_MEMORY, "omega-audit-kept-"));
      folders.push(folder);
      const file = path.join(folder, "audit.json");
      const store = new FileOmegaAuditLogStore(file, key);
      for (const id of ["amy", "bob"]) await store.record(allow(id), AT);
      execFileSync("python3", ["-I", "-c", python, file]);
      await store.record(allow("cat"), AT);
      expect((await onDisk(file)).map((entry) => entry.authorization.principalId)).toEqual([
        "amy",
        "eve",
        "cat",
      ]);
      expect((await store.verifyChain()).ok).toBe(false);
    },
  );

  it("finds an edit made while the record itself is still finishing", async () => {
    const file = await ledgerPath();
    const store = new FileOmegaAuditLogStore(file);
    await store.record(allow("bob"), AT);
    disk.afterRename = async (target) => {
      disk.afterRename = undefined;
      await editInPlace(target, swap(await readFile(target, "utf8")));
    };
    await store.record(allow("cat"), AT);
    await store.record(allow("dan"), AT);
    expect((await onDisk(file)).map((entry) => entry.authorization.principalId)).toEqual([
      "eve",
      "cat",
      "dan",
    ]);
    expect((await store.verifyChain()).ok).toBe(false);
  });

  it("gives the error of the full read for a damaged file, changes nothing, and goes on when it is whole again", async () => {
    const file = await ledgerPath();
    const store = new FileOmegaAuditLogStore(file, KEY);
    const first = await store.record(allow("first"), AT);
    const second = await store.record(allow("second"), AT);
    const whole = await readFile(file, "utf8");
    await truncate(file, whole.length - 30);
    for (let attempt = 0; attempt < 2; attempt += 1)
      await expect(store.record(allow("no"), AT)).rejects.toThrow(SyntaxError);
    expect(await readFile(file, "utf8")).toBe(whole.slice(0, -30));
    await writeFile(file, whole);
    const third = await store.record(allow("third"), AT);
    expect(await readFile(file, "utf8")).toBe(asText([first, second, third]));
    expect(await store.verifyChain()).toEqual({ ok: true, length: 3 });
  });

  it("gives the error of the full read for a file with something added behind its end, and changes nothing", async () => {
    const file = await ledgerPath();
    const store = new FileOmegaAuditLogStore(file, KEY);
    for (const id of ["amy", "bob"]) await store.record(allow(id), AT);
    const longer = `${await readFile(file, "utf8")}{"added": true}\n`;
    await writeFile(file, longer);
    await expect(store.record(allow("cat"), AT)).rejects.toThrow(SyntaxError);
    expect(await readFile(file, "utf8")).toBe(longer);
    expect((await store.verifyChain()).ok).toBe(false);
  });

  it("does not sign a shortened ledger as whole", async () => {
    const file = await ledgerPath();
    const store = new FileOmegaAuditLogStore(file, KEY);
    const entries = [
      await store.record(allow("a"), AT),
      await store.record(allow("b"), AT),
      await store.record(allow("c"), AT),
    ];
    await writeFile(file, asText(entries.slice(0, 1)));
    await store.record(allow("d"), AT);
    expect(await readAuditChainAnchor(file, KEY)).toMatchObject({
      kind: "verified",
      anchor: { length: 3, headHash: entries[2]!.hash },
    });
    expect(await store.verifyChain()).toMatchObject({
      ok: false,
      firstBreak: { reason: "length_anchor_mismatch" },
    });
  });
});

describe("the copy in memory", () => {
  it("is not reached by what a caller does with the entries it was given or gave", async () => {
    const file = await ledgerPath();
    const store = new FileOmegaAuditLogStore(file, KEY);
    const given = allow("given", { note: { text: "as recorded" } } as unknown as Record<
      string,
      never
    >);
    const recorded = await store.record(given, AT);
    await store.record(allow("other"), AT);
    const truth = await readFile(file, "utf8");

    const spoil = (entry: OmegaAuditLogEntry) => {
      const open = entry as unknown as {
        hash: string;
        entryId: string;
        authorization: { decision: string; metadata?: { note: { text: string } } };
      };
      open.hash = "0".repeat(64);
      open.entryId = "gone";
      open.authorization.decision = "deny";
      if (open.authorization.metadata) open.authorization.metadata.note.text = "changed";
    };
    const id = recorded.entryId;
    spoil((await store.get(id))!);
    const listed = await store.list();
    listed.forEach(spoil);
    listed.length = 0;
    spoil(recorded);

    expect(await store.list()).toEqual(await new FileOmegaAuditLogStore(file, KEY).list());
    expect((await store.get(id))!.authorization.metadata).toEqual({
      note: { text: "as recorded" },
    });
    const next = await store.record(allow("next"), AT);
    expect(await readFile(file, "utf8")).toBe(
      asText([...(JSON.parse(truth) as { entries: OmegaAuditLogEntry[] }).entries, next]),
    );
    expect(await store.verifyChain()).toEqual({ ok: true, length: 3 });
  });

  it.each([
    {
      when: "before the new file is in place",
      kept: 1,
      fail: () => {
        disk.beforeRename = () => {
          throw new Error("disk full");
        };
      },
    },
    {
      when: "after the new file is in place",
      kept: 2,
      fail: () => {
        disk.syncDirectory = () => {
          throw new Error("disk full");
        };
      },
    },
  ])("equals the file after a write that failed $when", async ({ kept, fail }) => {
    const file = await ledgerPath();
    const store = new FileOmegaAuditLogStore(file, KEY);
    await store.record(allow("a"), AT);
    fail();
    await expect(store.record(allow("b"), AT)).rejects.toThrow("disk full");
    resetDisk();
    expect(await onDisk(file)).toHaveLength(kept);
    expect(await store.list()).toEqual(await new FileOmegaAuditLogStore(file, KEY).list());
    await store.record(allow("c"), AT);
    expect(await onDisk(file)).toHaveLength(kept + 1);
    expect(await store.verifyChain()).toEqual({ ok: true, length: kept + 1 });
  });

  it("is not set back by a list that began before a record ended", async () => {
    const file = await ledgerPath();
    await new FileOmegaAuditLogStore(file).record(allow("a"), AT);
    const store = new FileOmegaAuditLogStore(file);
    let goOn = () => {};
    const recorded = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    disk.afterRead = () => {
      disk.afterRead = undefined; // Only the list waits; the record reads for itself.
      return recorded;
    };
    const listed = store.list();
    await vi.waitFor(() => expect(disk.afterRead).toBeUndefined());
    await store.record(allow("b"), AT);
    goOn();
    expect(await listed).toHaveLength(2);
    expect(await store.list()).toHaveLength(2);
    await store.record(allow("c"), AT);
    expect(await store.verifyChain()).toEqual({ ok: true, length: 3 });
  });
});

describe("several processes", () => {
  const CHILD = `
    const { FileOmegaAuditLogStore } = await import(process.argv[1]);
    const { authorizeOmegaOperation } = await import(process.argv[2]);
    const [,,, file, tag, count] = process.argv;
    const store = new FileOmegaAuditLogStore(file, Buffer.alloc(32, 7));
    for (let index = 0; index < Number(count); index += 1) {
      const entry = await store.record(authorizeOmegaOperation({ id: tag + "-" + index, roles: ["admin"] }, { action: "promote", resource: "release" },
        { roles: [{ role: "admin", grants: [{ resource: "*", actions: ["*"] }] }], defaultDecision: "deny" }));
      process.stdout.write(entry.entryId + "\\n");
    }`;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = (name: string) => new URL(name, import.meta.url).href;
  const start = (file: string, tag: string, count: number) =>
    spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        CHILD,
        source("./audit-log-store.ts"),
        source("./operation-authorization.ts"),
        file,
        tag,
        String(count),
      ],
      { cwd: here, stdio: ["ignore", "pipe", "inherit"] },
    );

  it("lose nothing and keep one chain when they write at the same time", async () => {
    const file = await ledgerPath();
    const children = ["one", "two", "three"].map((tag) => start(file, tag, 25));
    const own = new FileOmegaAuditLogStore(file, KEY);
    const mine = Array.from({ length: 25 }, (_, index) => own.record(allow(`own-${index}`), AT));
    const codes = await Promise.all(
      children.map(async (child) => ((await once(child, "close")) as [number])[0]),
    );
    await Promise.all(mine);
    expect(codes).toEqual([0, 0, 0]);
    const names = (await onDisk(file)).map((entry) => entry.authorization.principalId);
    expect(new Set(names).size).toBe(100);
    for (const tag of ["one", "two", "three", "own"]) {
      expect(names.filter((name) => name.startsWith(`${tag}-`))).toEqual(
        Array.from({ length: 25 }, (_, index) => `${tag}-${index}`),
      );
    }
    expect(await own.verifyChain()).toEqual({ ok: true, length: 100 });
  }, 60_000);

  it("leave the old file or the new one when they are killed in the middle, with every acknowledged entry", async () => {
    const file = await ledgerPath();
    const acknowledged: string[] = [];
    for (let round = 0; round < 6; round += 1) {
      const child = start(file, `round-${round}`, 100_000);
      const closed = once(child, "close");
      let seen = 0;
      for await (const line of createInterface({ input: child.stdout! })) {
        acknowledged.push(line);
        if (++seen === 5 + round) {
          await delay(round); // Another moment of the write each time.
          child.kill("SIGKILL");
        }
      }
      await closed;
      // The next writer waits for the lock of a killed one, as its error text says: a person moves it aside.
      if (
        await access(`${file}.lock`).then(
          () => true,
          () => false,
        )
      )
        await rename(`${file}.lock`, `${file}.lock.${round}`);
      const ids = (await onDisk(file)).map((entry) => entry.entryId);
      expect(ids.length - acknowledged.length).toBeGreaterThanOrEqual(0);
      expect(acknowledged.every((id) => ids.includes(id))).toBe(true);
      const reader = new FileOmegaAuditLogStore(file, KEY);
      expect((await reader.verifyChain()).ok).toBe(true);
      acknowledged.push((await reader.record(allow(`after-${round}`), AT)).entryId);
      expect((await reader.verifyChain()).ok).toBe(true);
    }
  }, 60_000);
});
