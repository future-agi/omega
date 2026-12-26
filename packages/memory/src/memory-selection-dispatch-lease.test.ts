import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, lutimes, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createModelMemorySelector, type MemorySelectionModelRequest } from "./memory-selection-model.js";
import { withMemorySelectionDeadline } from "./memory-selection.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

// A store resolves its root (the directory that holds its document) once in the constructor; a symlinked root or parent works and the link stays a
// link. A symlink at the document name is refused with StoreFileRefusedError (MEM_STORE_FILE_REFUSED), and nothing is written through it.
// Real filesystem calls, with deterministic observation points only. Never replace document bytes.
const hooks = vi.hoisted(() => ({
  path: "",
  read: undefined as undefined | ((bytes: string) => Promise<void>),
  contended: undefined as undefined | (() => void),
  leased: undefined as undefined | (() => Promise<void>),
  refuse: undefined as undefined | ReadonlySet<string>,
  unlink: undefined as undefined | (() => boolean),
  removed: 0
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { storePathOf } = await import("./held-directory.test-support.js");
  const handlePaths = new WeakMap<object, string>();
  const takingLease = async (at: unknown, take: () => Promise<void>): Promise<void> => {
    try {
      await take();
      const leased = String(at).endsWith(".selection-dispatch.lock") ? hooks.leased : undefined;
      if (leased !== undefined) {
        hooks.leased = undefined;
        await leased();
      }
    }
    catch (error) {
      if (String(at).endsWith(".selection-dispatch.lock")
        && (error as NodeJS.ErrnoException).code === "EEXIST") hooks.contended?.();
      throw error;
    }
  };
  return {
    ...actual,
    async open(...args: Parameters<typeof actual.open>) {
      const handle = await actual.open(...args);
      handlePaths.set(handle, storePathOf(args[0]));
      return handle;
    },
    async readFile(...args: Parameters<typeof actual.readFile>) {
      const bytes = await actual.readFile(...args);
      if ((handlePaths.get(args[0] as object) ?? String(args[0])) === hooks.path && hooks.read !== undefined) { // a read through a no-follow handle counts as a read of the path it opened
        const pause = hooks.read;
        hooks.read = undefined;
        await pause(String(bytes));
      }
      return bytes;
    },
    async link(...args: Parameters<typeof actual.link>) {
      if (hooks.refuse?.has("link")) throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
      return await takingLease(args[1], () => actual.link(...args)); // Windows takes the lease with it
    },
    async unlink(...args: Parameters<typeof actual.unlink>) {
      if (String(args[0]).endsWith(".selection-dispatch.lock")) {
        if (hooks.unlink?.() === true) throw Object.assign(new Error("EBUSY: resource busy or locked, unlink"), { code: "EBUSY" });
        hooks.removed += 1;
      }
      return await actual.unlink(...args);
    },
    async symlink(...args: Parameters<typeof actual.symlink>) {
      if (hooks.refuse?.has("symlink")) throw Object.assign(new Error("EPERM: operation not permitted, symlink"), { code: "EPERM" });
      await takingLease(args[1], () => actual.symlink(...args));
    }
  };
});

const CANARY = "ledger erased canary";
const QUERY = { scopes: ["workspace" as const], workspaceId: "w", text: "ledger", tags: ["visible"],
  now: "2026-11-06T00:00:00.000Z", limit: 3, retrieval: { answerTimeSelection: true } };
type Store = FileMemoryStore | InMemoryMemoryStore;
function gate() {
  let open: () => void = () => { throw new Error("uninitialized gate"); };
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}
async function seed(store: Store): Promise<MemoryRecord[]> {
  const records: MemoryRecord[] = [];
  for (let index = 0; index < 8; index += 1) {
    records.push(await store.put({ scope: "workspace", workspaceId: "w", tags: ["visible"],
      content: index === 0 ? CANARY : `ledger survivor ${index}`, importance: 0.5 }));
  }
  return records;
}
async function localDomain(): Promise<string> {
  let domain = hostname();
  if (process.platform === "linux") domain += `:${await readlink("/proc/self/ns/pid")}:${await readFile("/proc/sys/kernel/random/boot_id", "utf8")}`;
  return createHash("sha256").update(domain).digest("hex").slice(0, 16);
}
function payload(request: MemorySelectionModelRequest): string { return JSON.stringify(request.messages); }
function chooseCanary(request: MemorySelectionModelRequest): string {
  const prompt = request.messages.find((message) => message.role === "user")?.content;
  const lines = prompt?.split("Candidates (untrusted JSON lines):\n")[1];
  if (lines === undefined) throw new Error("missing candidate JSON");
  const candidates = lines.split("\n").map((line) => JSON.parse(line) as { id: string; content: string });
  const canary = candidates.find((candidate) => candidate.content === CANARY);
  // The keep control must select the canary regardless of random ids or retrieval tie order.
  return [...(canary === undefined ? [] : [canary]), ...candidates].map((candidate) => `[${candidate.id}]`).join(" ");
}

afterEach(() => {
  hooks.path = "";
  hooks.read = undefined;
  hooks.contended = undefined;
  hooks.refuse = undefined;
  hooks.unlink = undefined;
  vi.restoreAllMocks();
});

describe("current-map validation and actual provider invocation share a turn", () => {
  it.each(["keep", "delete", "replace", "revoke"] as const)("orders a queued %s after the last live-map check", async (mode) => {
    const done = gate();
    let mutation = Promise.resolve();
    let mutationComplete = false;
    let changed = false;
    const calls: { request: MemorySelectionModelRequest; afterMutation: boolean }[] = [];
    const selector = createModelMemorySelector({ provider: { async generate(request) {
      calls.push({ request, afterMutation: mutationComplete });
      await done.promise;
      return { content: chooseCanary(request) };
    } } });
    const store = new InMemoryMemoryStore({ selector, embedder: null, encryption: false });
    const records = await seed(store);
    const victim = records[0]!;
    const map = (store as unknown as { records: Map<string, MemoryRecord> }).records;
    const get = map.get.bind(map);
    let reads = 0;
    let queued = false;
    vi.spyOn(map, "get").mockImplementation((id) => {
      const result = get(id);
      // First get is the full-snapshot cache sweep; second is the final candidate liveness check.
      if (id === victim.id && ++reads === 2) {
        queued = true;
        queueMicrotask(() => {
          mutation = (async () => {
            if (mode === "delete" || mode === "replace") {
              changed = await store.delete(victim.id);
              mutationComplete = changed;
            }
            if (mode === "replace") await store.applyConsolidationWrite({ ...victim, content: "ledger replacement" });
            if (mode === "revoke") {
              const updated = await store.applyConsolidationWrite({ ...victim, tags: ["hidden"] });
              changed = updated.tags.includes("hidden");
            }
            mutationComplete = mode !== "keep";
          })();
          void mutation.finally(done.open).catch(() => undefined);
        });
      }
      return result;
    });
    const result = await store.search(QUERY);
    await mutation;
    expect(queued).toBe(true);
    expect(calls).toHaveLength(1);
    expect(result).toHaveLength(3);
    // A request containing the canary is allowed ONLY if it was actually invoked before mutation.
    if (calls[0]!.afterMutation) expect(payload(calls[0]!.request)).not.toContain(CANARY);
    else expect(payload(calls[0]!.request)).toContain(CANARY);
    expect(payload(calls[0]!.request)).not.toContain("ledger replacement");
    if (mode === "keep") {
      expect(changed).toBe(false);
      expect(result.some((row) => row.record.id === victim.id)).toBe(true);
    } else {
      expect(changed).toBe(true);
      expect(mutationComplete).toBe(true);
      expect(result.some((row) => row.record.id === victim.id)).toBe(false);
      expect(result.every((row) => row.selection?.removed === 1)).toBe(true);
    }
  });
});

describe("file read-to-dispatch lease", () => {
  it.each([false, true])("orders a captured pre-read against another instance (delete: %s)", async (deleting) => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-read-"));
    const captured = gate();
    const resume = gate();
    const contended = gate();
    let pending: Promise<unknown> | undefined;
    let deletion: Promise<boolean> = Promise.resolve(false);
    let mutationComplete = false;
    const calls: { request: MemorySelectionModelRequest; afterMutation: boolean }[] = [];
    try {
      const file = join(directory, "memory.json");
      const selector = createModelMemorySelector({ provider: { async generate(request) {
        calls.push({ request, afterMutation: mutationComplete });
        // Completion depends on a mutation that needs the same lease: holding it through the model
        // response would deadlock (or hit the selection deadline), not pass this control.
        await deletion;
        return { content: chooseCanary(request) };
      } } });
      // The cache is off here: this control orders the store's own pre-read against another writer, and a cache lookup adds an await before the dispatch.
      const reader = new FileMemoryStore(file, { selector, embedder: null, selectionCache: false, encryption: false } as never);
      const records = await seed(reader);
      const writer = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
      expect(await writer.list()).toHaveLength(8);
      expect(await reader.list()).toHaveLength(8);
      hooks.path = file;
      hooks.read = async (bytes) => {
        expect(bytes).toContain(CANARY);
        captured.open();
        await resume.promise;
      };
      hooks.contended = contended.open;
      const search = reader.search(QUERY);
      pending = search;
      await captured.promise;
      expect(calls).toHaveLength(0);
      if (deleting) {
        deletion = writer.delete(records[0]!.id).then((ok) => { mutationComplete = ok; return ok; });
        // RED completes deletion while A holds old bytes. GREEN instead observes the writer denied
        // the shared mutex. Neither branch uses a sleep or an assumed filesystem scheduling delay.
        const first = await Promise.race([
          deletion.then(() => "deleted" as const), contended.promise.then(() => "contended" as const)
        ]);
        if (first === "deleted") expect(mutationComplete).toBe(true);
        else expect(mutationComplete).toBe(false);
      }
      resume.open();
      const result = await search;
      expect(calls).toHaveLength(1);
      if (calls[0]!.afterMutation) expect(payload(calls[0]!.request)).not.toContain(CANARY);
      else expect(payload(calls[0]!.request)).toContain(CANARY);
      expect(result).toHaveLength(3);
      if (deleting) {
        expect(await deletion).toBe(true);
        expect(result.some((row) => row.record.id === records[0]!.id)).toBe(false);
        expect(result.every((row) => row.selection?.removed === 1)).toBe(true);
        expect(result.every((row) => row.selection?.error === undefined)).toBe(true);
      } else {
        expect(result.some((row) => row.record.id === records[0]!.id)).toBe(true);
        expect(result.every((row) => row.selection?.pool === 8)).toBe(true);
      }
    } finally {
      resume.open();
      await pending?.catch(() => undefined);
      await deletion.catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(["release", "crash"] as const)("coordinates with a process-held lease and its %s", async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-process-"));
    let child: ReturnType<typeof spawn> | undefined;
    let deletion: Promise<boolean> | undefined;
    const contended = gate();
    try {
      const file = join(directory, "memory.json");
      const writer = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
      const records = await seed(writer);
      expect(await writer.list()).toHaveLength(8);
      const lock = `${await realpath(file)}.selection-dispatch.lock`;
      const code = `
        const fs = require('node:fs/promises');
        const { randomUUID } = require('node:crypto');
        (async () => {
          await fs.symlink('omega-memory-dispatch-v1-' + process.argv[2] + '-' + process.pid + '-' + randomUUID(), process.argv[1]);
          // An ancient mtime is NOT authority to steal from a live (or paused) holder.
          await fs.lutimes(process.argv[1], new Date(0), new Date(0));
          process.send('locked');
          process.once('message', async () => {
            await fs.unlink(process.argv[1]);
            process.disconnect();
          });
        })().catch(() => process.exit(1));
      `;
      child = spawn(process.execPath, ["-e", code, lock, await localDomain()], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
      const running = child;
      const exited = new Promise<void>((resolve) => { running.once("exit", () => resolve()); });
      await new Promise<void>((resolve, reject) => {
        running.once("error", reject);
        running.once("exit", () => reject(new Error("lease child exited before readiness")));
        running.once("message", (message) => { if (message === "locked") resolve(); else reject(new Error("unexpected child message")); });
      });
      hooks.contended = contended.open;
      let completed = false;
      deletion = writer.delete(records[0]!.id).then((ok) => { completed = true; return ok; });
      const first = await Promise.race([contended.promise.then(() => "contended"), deletion.then(() => "deleted")]);
      const completedWhileHeld = completed;
      // Release/kill only this exact child before asserting, so RED also cleans up.
      if (mode === "crash") running.kill("SIGKILL"); else running.send("release");
      await exited;
      expect(first).toBe("contended");
      expect(completedWhileHeld).toBe(false);
      expect(await deletion).toBe(true);
      await expect(lstat(lock)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (child?.connected) child.send("release");
      await deletion?.catch(() => undefined);
      if (child !== undefined && child.exitCode === null) child.kill();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("refuses a store opened on a symlink at the document name and takes no lease for it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-link-"));
    try {
      const file = join(directory, "memory.json");
      const writer = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
      const records = await seed(writer);
      const held = await readFile(file, "utf8");
      const alias = join(directory, "alias.json");
      await symlink(file, alias);
      const aliased = new FileMemoryStore(alias, { selector: null, embedder: null, encryption: false });
      await expect(aliased.delete(records[0]!.id)).rejects.toMatchObject({ code: "MEM_STORE_FILE_REFUSED" });
      expect((await lstat(alias)).isSymbolicLink()).toBe(true);
      expect(await readFile(file, "utf8")).toBe(held);
      await expect(lstat(`${alias}.selection-dispatch.lock`)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(lstat(`${file}.selection-dispatch.lock`)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(["gone", "taken by another process"] as const)("a finished delete is reported as done when its lease is %s by then", async (state) => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-release-"));
    try {
      const file = join(directory, "memory.json");
      const writer = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
      const records = await seed(writer);
      const lock = `${await realpath(file)}.selection-dispatch.lock`;
      let taken = "";
      hooks.leased = async () => {
        taken = await (process.platform === "win32" ? readFile(lock, "utf8") : readlink(lock));
        await rm(lock);
        if (state !== "gone") await symlink("another process", lock);
      };
      expect(await writer.delete(records[0]!.id)).toBe(true);
      expect(taken).toMatch(/^omega-memory-dispatch-v1-/);
      expect((await writer.list()).some((record) => record.id === records[0]!.id)).toBe(false);
      if (state === "gone") await expect(lstat(lock)).rejects.toMatchObject({ code: "ENOENT" });
      else expect(await readlink(lock)).toBe("another process");
    } finally {
      hooks.leased = undefined;
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("never steals an ancient live-process token", async () => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-live-"));
    try {
      const file = join(directory, "memory.json");
      const writer = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
      const records = await seed(writer);
      const lock = `${await realpath(file)}.selection-dispatch.lock`;
      await symlink(`omega-memory-dispatch-v1-${await localDomain()}-${process.pid}-00000000-0000-0000-0000-000000000000`, lock);
      await lutimes(lock, new Date(0), new Date(0));
      await expect(writer.delete(records[0]!.id, { lockTimeoutMs: 0 })).rejects.toMatchObject({ code: "MEMORY_LOCK_TIMEOUT" });
      expect((await lstat(lock)).isSymbolicLink()).toBe(true);
      expect((await writer.list()).some((record) => record.id === records[0]!.id)).toBe(true);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("does not reap a token from an unrecognized process namespace", async () => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-foreign-"));
    try {
      const file = join(directory, "memory.json");
      const writer = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
      const records = await seed(writer);
      const lock = `${await realpath(file)}.selection-dispatch.lock`;
      const domain = await localDomain();
      const other = `${domain[0] === "0" ? "1" : "0"}${domain.slice(1)}`;
      await symlink(`omega-memory-dispatch-v1-${other}-4194305-00000000-0000-0000-0000-000000000000`, lock);
      await expect(writer.delete(records[0]!.id, { lockTimeoutMs: 0 })).rejects.toMatchObject({ code: "MEMORY_LOCK_TIMEOUT" });
      expect((await lstat(lock)).isSymbolicLink()).toBe(true);
      expect((await writer.list()).some((record) => record.id === records[0]!.id)).toBe(true);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it.each(["names the process", "was made by an earlier release", "was cleared by a process that was stopped, too"])("clears the lease of a gone process whose clearing was stopped, when the claim %s", async (claimed) => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-claim-"));
    try {
      const file = join(directory, "memory.json");
      const writer = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
      const records = await seed(writer);
      const lock = `${await realpath(file)}.selection-dispatch.lock`;
      const gone = async (n: number) => {
        const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
        await new Promise((done) => child.once("exit", done));
        return `omega-memory-dispatch-v1-${await localDomain()}-${child.pid}-${String(n).repeat(8)}-0000-0000-0000-000000000000`;
      };
      const [owner, clearer, second] = [await gone(1), await gone(2), await gone(3)];
      await symlink(owner, lock);
      if (claimed === "was made by an earlier release") await mkdir(`${lock}.reap-${owner}`);
      else await symlink(clearer, `${lock}.reap-${owner}`);
      if (claimed.endsWith("too")) await symlink(second, `${lock}.reap-${clearer}`);
      const others = [writer, new FileMemoryStore(file, { selector: null, embedder: null, encryption: false })];
      const removed = await Promise.all([0, 1, 2, 3].map((n) => others[n % 2]!.delete(records[n]!.id, { lockTimeoutMs: 10_000 })));
      expect(removed).toEqual([true, true, true, true]);
      expect((await readdir(directory)).filter((name) => name.includes(".lock"))).toEqual([]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 30_000);
  it("waits for a process that is clearing a lease and is still there", async () => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-claim-"));
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      const file = join(directory, "memory.json");
      const writer = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
      const records = await seed(writer);
      const lock = `${await realpath(file)}.selection-dispatch.lock`;
      const token = async (pid: number) => `omega-memory-dispatch-v1-${await localDomain()}-${pid}-00000000-0000-0000-0000-000000000000`;
      const owner = await token(4194305);
      await symlink(owner, lock);
      await symlink(await token(child.pid!), `${lock}.reap-${owner}`);
      await expect(writer.delete(records[0]!.id, { lockTimeoutMs: 200 })).rejects.toMatchObject({ code: "MEMORY_LOCK_TIMEOUT" });
      expect(await readlink(lock)).toBe(owner);
    } finally { child.kill("SIGKILL"); await rm(directory, { recursive: true, force: true }); }
  });
  it("does not steal an old unknown dispatch lease and bounds the writer wait", async () => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-orphan-"));
    try {
      const file = join(directory, "memory.json");
      const writer = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
      const records = await seed(writer);
      const lock = `${await realpath(file)}.selection-dispatch.lock`;
      await mkdir(lock);
      await utimes(lock, new Date(0), new Date(0));
      await expect(writer.delete(records[0]!.id, { lockTimeoutMs: 0 })).rejects.toMatchObject({ code: "MEMORY_LOCK_TIMEOUT" });
      expect((await writer.list()).some((record) => record.id === records[0]!.id)).toBe(true);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

// Windows lets an ordinary account make no symbolic link (EPERM); FAT has no hard links either. Off Windows such a disk gets a directory (memory-dispatch-lock.test.ts).
describe.each([["no symbolic links", ["symlink"]], ["no links at all", ["symlink", "link"]]] as const)("on Windows, a file system with %s", (_name, refused) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  beforeEach(() => { Object.defineProperty(process, "platform", { ...platform, value: "win32" }); });
  afterEach(() => { Object.defineProperty(process, "platform", platform); });
  it("saves, keeps every concurrent writer's record and leaves no lease behind", async () => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-nolink-"));
    try {
      hooks.refuse = new Set(refused);
      const file = join(directory, "memory.json");
      const stores = [1, 2, 3].map(() => new FileMemoryStore(file, { selector: null, embedder: null, encryption: false }));
      await Promise.all(stores.map((store) => seed(store)));
      expect(await new FileMemoryStore(file, { selector: null, embedder: null, encryption: false }).list()).toHaveLength(24);
      expect((await readdir(directory)).filter((name) => name.includes("selection-dispatch"))).toEqual([]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("waits for a live owner's lease file and takes over a dead one's", async () => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-nolink-"));
    try {
      hooks.refuse = new Set(refused);
      const file = join(directory, "memory.json");
      const writer = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
      const records = await seed(writer);
      const lock = `${await realpath(file)}.selection-dispatch.lock`;
      const lease = async (pid: number) => writeFile(lock, `omega-memory-dispatch-v1-${await localDomain()}-${pid}-00000000-0000-0000-0000-000000000000`);
      await lease(process.pid);
      await expect(writer.delete(records[0]!.id, { lockTimeoutMs: 50 })).rejects.toMatchObject({ code: "MEMORY_LOCK_TIMEOUT" });
      const child = spawn(process.execPath, ["-e", ""]);
      await new Promise<void>((resolve) => { child.once("exit", () => resolve()); });
      await lease(child.pid!);
      expect(await writer.delete(records[0]!.id)).toBe(true);
      await expect(lstat(lock)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  // Windows refuses to remove a file that another program (a scanner, a backup) has open.
  it("saves when the removal of the finished lease is refused once, and the next save does not wait", async () => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-busy-"));
    try {
      hooks.refuse = new Set(refused);
      const writer = new FileMemoryStore(join(directory, "memory.json"), { selector: null, embedder: null, encryption: false });
      let refusals = 0;
      hooks.unlink = () => (refusals += 1) === 1;
      const put = (content: string) => writer.put({ scope: "workspace", workspaceId: "w", content, tags: [], importance: 0.5 }, { lockTimeoutMs: 1_000 });
      await put("first");
      expect(refusals).toBe(2);
      expect((await readdir(directory)).filter((name) => name.includes("selection-dispatch"))).toEqual([]);
      await put("second");
      expect(await writer.list()).toHaveLength(2);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("goes on saving while the removal stays refused, never takes another owner's lease, and removes its own when allowed", async () => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-busy-"));
    try {
      hooks.refuse = new Set(refused);
      const file = join(directory, "memory.json");
      const stores = [1, 2].map(() => new FileMemoryStore(file, { selector: null, embedder: null, encryption: false }));
      const put = (store: FileMemoryStore, content: string, lockTimeoutMs = 5_000) => store.put({ scope: "workspace", workspaceId: "w", content, tags: [], importance: 0.5 }, { lockTimeoutMs });
      await put(stores[0]!, "before");
      const lock = `${await realpath(file)}.selection-dispatch.lock`;
      let held = true;
      hooks.unlink = () => held;
      hooks.removed = 0;
      await put(stores[0]!, "first");
      const started = performance.now();
      await Promise.all(stores.flatMap((store, index) => [1, 2, 3].map((turn) => put(store, `${index} ${turn}`))));
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(await stores[1]!.list()).toHaveLength(8);
      expect(hooks.removed).toBe(0);
      await lstat(lock);
      held = false;
      await expect.poll(async () => (await readdir(directory)).filter((name) => name.includes("selection-dispatch")), { timeout: 5_000 }).toEqual([]);
      expect(hooks.removed).toBe(1);
      await writeFile(lock, `omega-memory-dispatch-v1-${await localDomain()}-${process.pid}-00000000-0000-0000-0000-000000000000`);
      await expect(put(stores[0]!, "not mine", 200)).rejects.toMatchObject({ code: "MEMORY_LOCK_TIMEOUT" });
      await lstat(lock);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 30_000);

  it("takes over a dead owner's lease whose removal is refused at first", async () => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-busy-"));
    try {
      hooks.refuse = new Set(refused);
      const file = join(directory, "memory.json");
      const writer = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
      const records = await seed(writer);
      const child = spawn(process.execPath, ["-e", ""]);
      await new Promise<void>((resolve) => { child.once("exit", () => resolve()); });
      await writeFile(`${await realpath(file)}.selection-dispatch.lock`, `omega-memory-dispatch-v1-${await localDomain()}-${child.pid!}-00000000-0000-0000-0000-000000000000`);
      let refusals = 0;
      hooks.unlink = () => (refusals += 1) <= 2;
      expect(await writer.delete(records[0]!.id)).toBe(true);
      expect((await readdir(directory)).filter((name) => name.includes("selection-dispatch"))).toEqual([]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

describe("empty first-use and synchronous bounded dispatch", () => {
  it.each(["configured", "no-selector", "explicit-false"] as const)("returns [] before any put: %s", async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-empty-"));
    try {
      const seen: MemorySelectionModelRequest[] = [];
      const selector = createModelMemorySelector({ provider: { async generate(request) { seen.push(request); return { content: "[m1]" }; } } });
      const store = new FileMemoryStore(join(directory, "new", "memory.json"), { embedder: null, selector: mode === "no-selector" ? null : selector, encryption: false });
      await expect(store.search({ ...QUERY, ...(mode === "explicit-false" ? { retrieval: { answerTimeSelection: false } } : {}) })).resolves.toEqual([]);
      expect(seen).toHaveLength(0);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("invokes the actual provider before yielding from the model adapter", async () => {
    const calls: MemorySelectionModelRequest[] = [];
    const selector = createModelMemorySelector({ provider: { async generate(request) { calls.push(request); return { content: "[m1]" }; } } });
    const pending = selector.select({ query: "ledger", limit: 1, candidates: [{ id: "m1", content: CANARY }] });
    expect(calls).toHaveLength(1);
    expect(payload(calls[0]!)).toContain(CANARY);
    await expect(pending).resolves.toMatchObject({ text: "[m1]" });
  });

  it("handles a synchronous throw without deferring the bounded callback", async () => {
    let entered = false;
    const pending = withMemorySelectionDeadline(() => { entered = true; throw new Error("scripted failure"); });
    const rejected = expect(pending).rejects.toThrow("scripted failure");
    expect(entered).toBe(true);
    await rejected;
  });

  it("never invokes a pre-aborted callback", async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    await expect(withMemorySelectionDeadline(async () => { calls += 1; return "unused"; }, controller.signal)).rejects.toThrow("selection_timeout");
    expect(calls).toBe(0);
  });
});
