/** What a refused save tells a person about a dispatch lease that is not given back. The lease itself is never touched. */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dispatchLeaseOwner, heldDispatchLease } from "./memory-dispatch-holder.js";
import { FileMemoryStore } from "./stores/memory.js";

const START =
  "Timed out waiting for the memory dispatch lease; refusing to dispatch or write without it.";
const ID = "00000000-0000-0000-0000-000000000000";
let directory = "";
let lock = "";
let store: FileMemoryStore;

const note = (content: string) => ({
  scope: "workspace" as const,
  workspaceId: "w",
  tags: [],
  importance: 0.5,
  content,
});
interface Refused {
  readonly code?: string;
  readonly message: string;
  readonly details?: { readonly heldLease?: string };
}
const refused = (lockTimeoutMs: number): Promise<Refused> =>
  store.put(note("later"), { lockTimeoutMs }).then(
    () => ({ message: "saved" }),
    (error: unknown) => error as Refused,
  );
async function localDomain(): Promise<string> {
  let domain = hostname();
  if (process.platform === "linux")
    domain += `:${await readlink("/proc/self/ns/pid")}:${await readFile("/proc/sys/kernel/random/boot_id", "utf8")}`;
  return createHash("sha256").update(domain).digest("hex").slice(0, 16);
}
/** The lease as another program leaves it: a link whose text names the owner, on Windows a file with that text. */
const holdBy = (owner: string): Promise<void> =>
  process.platform === "win32" ? writeFile(lock, owner) : symlink(owner, lock);
const sinceOf = async (): Promise<string> =>
  new Date((await lstat(lock)).mtimeMs).toISOString().replace(/\.\d+Z$/, "Z");

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), "omega-lease-holder-")));
  const file = join(directory, "memory.json");
  lock = `${file}.selection-dispatch.lock`;
  store = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
  await store.put(note("first"));
});
afterEach(() => rm(directory, { recursive: true, force: true }));

describe("a save that is refused because of a lease nobody gives back", () => {
  it("names the file, since when, the process that cannot be seen from here, and what is safe to do", async () => {
    const owner = `omega-memory-dispatch-v1-ffffffffffffffff-17-${ID}`;
    await holdBy(owner);
    const error = await refused(30);
    expect(error.code).toBe("MEMORY_LOCK_TIMEOUT");
    expect(error.message).toBe(START); // no path and no advice where a model or a remote caller reads it
    expect(error.details?.heldLease).toBe(
      `The file '${lock}' has been held since ${await sinceOf()} by process 17, which cannot be seen from here (another container or computer, or before a restart). ` +
        "If a second try says the same and no Omega program uses this memory any more, here or elsewhere, delete that file.",
    );
    expect(error.details?.heldLease).not.toContain("\n");
    expect(await dispatchLeaseOwner(lock)).toBe(owner); // still there
    await unlink(lock); // the way out it names
    expect((await refused(1_000)).message).toBe("saved");
  });

  it("does not tell a person to delete the lease of a process that runs here", async () => {
    await holdBy(`omega-memory-dispatch-v1-${await localDomain()}-${process.pid}-${ID}`);
    expect((await refused(0)).details?.heldLease).toBe(
      `The file '${lock}' has been held since ${await sinceOf()} by process ${process.pid} on this computer, which still runs. ` +
        "Wait for it or end it; if it is not an Omega program, delete that file.",
    );
  });

  // A file, not a link: a link's own time cannot be set with `utimes`. The store reads both.
  const leftBy = async (pid: number, at: Date): Promise<void> => {
    await writeFile(lock, `omega-memory-dispatch-v1-${await localDomain()}-${pid}-${ID}`);
    await utimes(lock, at, at);
  };
  const ENDED =
    "which has ended. If a second try says the same and no Omega program uses this memory any more, here or elsewhere, delete that file.";

  it("does not say that a process still runs when a later one has its number, as in a container that was started again", async () => {
    const before = new Date(performance.timeOrigin - 5_000);
    await leftBy(process.pid, before);
    expect((await refused(0)).details?.heldLease).toContain(` by process ${process.pid}, ${ENDED}`);
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    try {
      await once(other, "spawn");
      await leftBy(other.pid!, before);
      const words = (await refused(0)).details?.heldLease;
      // Only Linux says when another process began.
      if (process.platform === "linux")
        expect(words).toContain(` by process ${other.pid}, ${ENDED}`);
      await leftBy(other.pid!, new Date());
      expect((await refused(0)).details?.heldLease).toContain(
        ` by process ${other.pid} on this computer, which still runs. `,
      );
    } finally {
      other.kill("SIGKILL");
    }
  });

  it("says that the owner has ended when the claim of another clean-up keeps its lease", async () => {
    const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await once(gone, "exit");
    const owner = `omega-memory-dispatch-v1-${await localDomain()}-${gone.pid}-${ID}`;
    await holdBy(owner);
    const claim = `${lock}.reap-${owner}`;
    const elsewhere = `omega-memory-dispatch-v1-ffffffffffffffff-17-${ID}`;
    await (process.platform === "win32" ? writeFile(claim, elsewhere) : symlink(elsewhere, claim));
    expect((await refused(0)).details?.heldLease).toContain(` by process ${gone.pid}, ${ENDED}`);
    expect(await dispatchLeaseOwner(lock)).toBe(owner); // only the words know it
  });

  it("says so when the lease names nobody, and calls a folder a folder", async () => {
    await mkdir(lock);
    await mkdir(join(lock, "one"));
    await mkdir(join(lock, "two"));
    expect((await refused(0)).details?.heldLease).toContain(
      `The folder '${lock}' has been held since ${await sinceOf()} by a program that it does not name. If a second try`,
    );
  });

  it("gives no advice to delete anything when the lease went to another owner meanwhile, or is free again", async () => {
    await holdBy(`omega-memory-dispatch-v1-ffffffffffffffff-18-${ID}`);
    expect(
      await heldDispatchLease(
        lock,
        lock,
        undefined,
        `omega-memory-dispatch-v1-ffffffffffffffff-17-${ID}`,
      ),
    ).toBe("Several programs save to this memory in turn: try again.");
    await unlink(lock);
    expect(await heldDispatchLease(lock, lock, undefined, "")).toBe("It is free again: try again.");
  });
});
