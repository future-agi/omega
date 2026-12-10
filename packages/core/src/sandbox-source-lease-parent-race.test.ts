import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DockerSandbox } from "./sandbox.js";

/**
 * Two Omega processes of one user share the source-root lease parents under the OS temp directory
 * (`.omega-<uid>/source-root-leases/<shard>`). A process that releases its last lease removes those parents once
 * they are empty, so they can vanish while another process is between creating one and using it. These tests make
 * that removal happen at each such moment, deterministically, and require the sandbox operation to still succeed.
 */
type Vanish = { readonly target: string; readonly when: "before" | "after"; readonly remove: readonly string[] };
const race = vi.hoisted(() => ({ armed: undefined as Vanish | undefined, fired: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  // The other process's release: it removes each named parent, deepest first, because each is empty.
  const removeParents = async (targets: readonly string[]): Promise<void> => {
    for (const target of targets) await actual.rmdir(target);
  };
  const lstat = async (...args: Parameters<typeof actual.lstat>): Promise<Awaited<ReturnType<typeof actual.lstat>>> => {
    const armed = race.armed;
    if (armed === undefined || args[0] !== armed.target) return actual.lstat(...args);
    race.armed = undefined;
    race.fired += 1;
    if (armed.when === "before") await removeParents(armed.remove);
    const metadata = await actual.lstat(...args);
    if (armed.when === "after") await removeParents(armed.remove);
    return metadata;
  };
  return { ...actual, lstat: lstat as unknown as typeof actual.lstat };
});

const userIdentity = typeof process.getuid === "function" ? String(process.getuid()) : "current-user";
const TEMP_VARIABLES = ["TMPDIR", "TMP", "TEMP"] as const;

describe("DockerSandbox source-root lease when another process removes the shared lease parents", () => {
  let outer = "";
  let isolatedTemp = "";
  const savedTemp = new Map<string, string | undefined>();

  beforeEach(async () => {
    outer = await realpath(await mkdtemp(path.join(tmpdir(), "omega-lease-parent-race-")));
    isolatedTemp = path.join(outer, "tmp");
    await mkdir(isolatedTemp, { mode: 0o700 });
    // A private temp directory, so the parents are this test's own and other workers' live leases cannot keep them.
    for (const name of TEMP_VARIABLES) {
      savedTemp.set(name, process.env[name]);
      process.env[name] = isolatedTemp;
    }
    race.armed = undefined;
    race.fired = 0;
  });

  afterEach(async () => {
    race.armed = undefined;
    for (const name of TEMP_VARIABLES) {
      const saved = savedTemp.get(name);
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    }
    savedTemp.clear();
    await rm(outer, { recursive: true, force: true });
  });

  const cases: readonly { readonly moment: string; readonly when: Vanish["when"]; readonly depth: 0 | 1 | 2 }[] = [
    { moment: "between creating the private root and checking it", when: "before", depth: 0 },
    { moment: "after checking the private root and before creating the next parent in it", when: "after", depth: 0 },
    { moment: "after checking every parent and before creating the lease file", when: "after", depth: 2 }
  ];

  it.each(cases)("still writes and releases its lease when the parents vanish $moment", async ({ when, depth }) => {
    const root = path.join(outer, "source");
    await mkdir(root);
    // The sandbox's lease path must land under the private temp directory, or this test proves nothing.
    expect(await realpath(tmpdir())).toBe(isolatedTemp);
    const privateRoot = path.join(isolatedTemp, `.omega-${userIdentity}`);
    const leaseRoot = path.join(privateRoot, "source-root-leases");
    const rootHash = createHash("sha256").update(await realpath(root)).digest("hex");
    const shardRoot = path.join(leaseRoot, rootHash.slice(0, 4));
    const parents = [privateRoot, leaseRoot, shardRoot];
    const lockPath = path.join(shardRoot, `${rootHash}.json`);
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root, dockerExecutable: process.execPath });

    race.armed = { target: parents[depth]!, when, remove: parents.slice(0, depth + 1).reverse() };
    await sandbox.writeFile("note.txt", "kept");

    expect(race.fired).toBe(1);
    expect(await readFile(path.join(root, "note.txt"), "utf8")).toBe("kept");
    expect(existsSync(lockPath)).toBe(false);
  });
});
