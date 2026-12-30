/**
 * An entry of the audit ledger is written, synced and in its place before the folder is synced. Where the system refuses
 * that last sync with EPERM, the entry is saved all the same, and `record` has to say so: a caller that hears of a failure
 * records the decision again. The platform is left as it is here: `audit-fsync-win32.test.ts` covers the sync that Windows skips.
 */
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FileOmegaAuditLogStore } from "./audit-log-store.js";
import { authorizeOmegaOperation } from "./operation-authorization.js";

const refuse = vi.hoisted(() => ({
  folder: undefined as string | undefined,
  rename: undefined as string | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { statSync } = await import("node:fs");
  const refusal = (code: string, what: string) =>
    Object.assign(new Error(`${code}: refused, ${what}`), { code });
  return {
    ...actual,
    open: async (file: Parameters<typeof actual.open>[0], ...rest: [string?, number?]) => {
      const isFolder = statSync(String(file), { throwIfNoEntry: false })?.isDirectory() === true;
      if (refuse.folder !== undefined && isFolder)
        throw refusal(refuse.folder, `open '${String(file)}'`);
      return actual.open(file, ...rest);
    },
    rename: async (from: string, to: string) => {
      if (refuse.rename !== undefined && to.endsWith(refuse.rename))
        throw refusal("EPERM", `rename '${to}'`);
      return actual.rename(from, to);
    },
  };
});

const KEY = Buffer.alloc(32, 7);
const allowed = () =>
  authorizeOmegaOperation(
    { id: "admin-1", roles: ["admin"] },
    { action: "promote", resource: "release" },
    {
      roles: [{ role: "admin", grants: [{ resource: "*", actions: ["*"] }] }],
      defaultDecision: "deny",
    },
  );

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-audit-folder-"));
});
afterEach(async () => {
  refuse.folder = undefined;
  refuse.rename = undefined;
  await rm(dir, { recursive: true, force: true });
});

it.each([
  ["unsigned", undefined],
  ["signed", KEY],
] as const)(
  "a saved entry is reported as saved when the folder cannot be synced (%s)",
  async (_name, key) => {
    const file = path.join(dir, "audit.json");
    const store = new FileOmegaAuditLogStore(file, key);
    refuse.folder = "EPERM";
    const first = await store.record(allowed());
    const second = await store.record(allowed());

    const reopened = new FileOmegaAuditLogStore(file, key);
    expect((await reopened.list()).map(({ entryId }) => entryId).sort()).toEqual([
      first.entryId,
      second.entryId,
    ]);
    expect(await reopened.verifyChain()).toMatchObject({ ok: true, length: 2 });
    expect((await readdir(dir)).filter((name) => /\.(?:tmp|lock)$/u.test(name))).toEqual([]);
  },
);

it("any other error of that sync is still one", async () => {
  refuse.folder = "EIO";
  await expect(
    new FileOmegaAuditLogStore(path.join(dir, "audit.json")).record(allowed()),
  ).rejects.toThrow("EIO");
});

it.each(["audit.json", ".anchor"])(
  "a rename that is refused is still an error: %s",
  async (name) => {
    const store = new FileOmegaAuditLogStore(path.join(dir, "audit.json"), KEY);
    await store.record(allowed());
    refuse.rename = name;
    await expect(store.record(allowed())).rejects.toThrow("EPERM");
  },
);
