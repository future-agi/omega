/**
 * R6, R5-P3 follow-up 1: the managed service log's read (`readJsonlSync`) checked the name with `existsSync` and read it by path, so a
 * symlink at `tree.jsonl` or `grants.jsonl` made this store replay ANOTHER STORE'S valid records. The read now opens the name
 * `O_RDONLY | O_NOFOLLOW` and refuses a link (value-free). Synthetic fixtures; canaries ERASURE_CANARY_<n>.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createManagedMemoryStore, type GrantOpRecord, type NodeOpRecord } from "./store.js";
import { OMEGA_MEMORY_ADMIN_OP_PROTOCOL } from "./types.js";

const roots: string[] = [];
afterAll(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const NODE: NodeOpRecord = {
  protocol: OMEGA_MEMORY_ADMIN_OP_PROTOCOL, op: "node_added", path: "org:other-store-ERASURE_CANARY_94",
  kind: "org", version: 1, at: "2026-07-01T00:00:00.000Z", by: "other-admin"
};
const GRANT: GrantOpRecord = {
  protocol: OMEGA_MEMORY_ADMIN_OP_PROTOCOL, op: "grant", node: "org:other-store-ERASURE_CANARY_94", principalId: "bo-ERASURE_CANARY_95",
  rights: ["read"], by: "other-admin", at: "2026-07-01T00:00:00.000Z"
} as GrantOpRecord;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "omega-r6-p3-svc-root-")), other = mkdtempSync(join(tmpdir(), "omega-r6-p3-svc-other-"));
  roots.push(root, other);
  const otherStore = createManagedMemoryStore({ rootDir: other });
  otherStore.appendNodeOp(NODE); otherStore.appendGrantOp(GRANT);
  mkdirSync(join(root, "memory-service"));
  return { root, other, link: (name: string) => symlinkSync(join(other, "memory-service", name), join(root, "memory-service", name)) };
}

function outcome<T>(run: () => T): { value?: T; error?: unknown } {
  try { return { value: run() }; } catch (error) { return { error }; }
}

describe("R6 R5-P3 follow-up 1: a link at a service log name does not replay another store's records", () => {
  for (const [name, load] of [
    ["tree.jsonl", (root: string) => createManagedMemoryStore({ rootDir: root }).loadNodeOps()],
    ["grants.jsonl", (root: string) => createManagedMemoryStore({ rootDir: root }).loadGrantOps()]
  ] as const) {
    it(`${name}: linked to another store's valid log, the load is refused and replays none of its records`, () => {
      const at = fixture();
      at.link(name);
      const result = outcome(() => load(at.root));
      expect(result.value ?? [], "the other store's records are not replayed").toEqual([]);
      expect(result.error, "the load is refused").toBeInstanceOf(Error);
      expect(String((result.error as Error).message)).not.toContain(at.root);
      expect(String((result.error as Error).message)).not.toContain(at.other);
    });
  }

  it("CONTROL a log with no link replays its records", () => {
    const at = fixture();
    expect(createManagedMemoryStore({ rootDir: at.other }).loadNodeOps()).toEqual([NODE]);
    expect(createManagedMemoryStore({ rootDir: at.other }).loadGrantOps()).toEqual([GRANT]);
  });
});
