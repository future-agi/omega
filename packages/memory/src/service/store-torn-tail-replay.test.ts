import {
  appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createMemoryEventLog } from "../event-log/index.js";
import { createMemoryScopeTree } from "./scope-tree.js";
import { createManagedMemoryService } from "./service.js";
import { createManagedMemoryStore } from "./store.js";

const ADMIN = "tail-admin";
const AT = "2026-07-01T00:00:00.000Z";
const ORG = "org:tail-fixture";
const HEALTHY = `${ORG}/team:healthy`;
const PRIOR = `${ORG}/team:prior`;
const ADDED = `${ORG}/team:added`;
const roots: string[] = [];
const tails = ["unterminated-valid", "torn-json", "terminated"] as const;
type Tail = typeof tails[number];

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-service-tail-"));
  roots.push(dir);
  return dir;
}

function open(rootDir: string) {
  return createManagedMemoryService({
    eventLog: createMemoryEventLog({ filePath: join(rootDir, "memory.jsonl") }),
    tree: createMemoryScopeTree({ now: () => AT }),
    rootDir,
    superAdminIds: [ADMIN],
    now: () => AT
  });
}

function seedTail(file: string, tail: Tail, appendValid: () => void): Buffer {
  if (tail === "torn-json") {
    // Include an incomplete UTF-8 sequence: preserving old bytes must not decode/re-encode them.
    appendFileSync(file, Buffer.concat([Buffer.from('{"op":"unfinished","data":"'), Buffer.from([0xe2, 0x82])]));
  } else {
    appendValid();
    if (tail === "unterminated-valid") truncateSync(file, statSync(file).size - 1);
  }
  return readFileSync(file);
}

function expectOnlyAppend(file: string, before: Buffer, record: unknown): void {
  const separator = before.length > 0 && before[before.length - 1] !== 0x0a ? "\n" : "";
  const expected = Buffer.concat([before, Buffer.from(`${separator}${JSON.stringify(record)}\n`)]);
  expect(readFileSync(file).equals(expected), "old bytes and exactly one new record are preserved").toBe(true);
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.each(tails)("managed memory replay after %s tail", (tail) => {
  it("retains an acknowledged scope addition after reopen", () => {
    const dir = root();
    const service = open(dir);
    service.addNode(ADMIN, { path: ORG });
    service.addNode(ADMIN, { path: HEALTHY });
    const file = join(dir, "memory-service", "tree.jsonl");
    const before = seedTail(file, tail, () => { service.addNode(ADMIN, { path: PRIOR }); });

    const acknowledged = service.addNode(ADMIN, { path: ADDED });
    expect(acknowledged.path).toBe(ADDED);
    expect(service.tree.has(ADDED)).toBe(true);

    const reopened = open(dir);
    expect(reopened.tree.has(ADDED), "acknowledged scope addition survives reopen").toBe(true);
    const expectedPaths = [ORG, HEALTHY, ...(tail === "torn-json" ? [] : [PRIOR]), ADDED];
    expect(reopened.tree.listNodes().map((node) => node.path)).toEqual(expectedPaths);
    expect(reopened.tree.requireNode(ADDED).version).toBe(acknowledged.version);
    const records = createManagedMemoryStore({ rootDir: dir }).loadNodeOps();
    expect(records.map((record) => record.path)).toEqual(expectedPaths);
    expectOnlyAppend(file, before, records.at(-1));
  });

  it("retains an acknowledged grant and prior healthy grants after reopen", () => {
    const dir = root();
    const service = open(dir);
    service.addNode(ADMIN, { path: ORG });
    service.addNode(ADMIN, { path: HEALTHY });
    service.grant(ADMIN, ORG, "steady-reader", ["read"]);
    const file = join(dir, "memory-service", "grants.jsonl");
    const before = seedTail(file, tail, () => { service.grant(ADMIN, ORG, "prior-reader", ["read"]); });

    const acknowledged = service.grant(ADMIN, ORG, "new-writer", ["read", "write"], { inherited: true });
    expect(acknowledged.principalId).toBe("new-writer");
    expect(service.evaluateAccess("new-writer", HEALTHY, "write").allowed).toBe(true);

    const reopened = open(dir);
    expect(reopened.evaluateAccess("new-writer", HEALTHY, "write").allowed, "acknowledged grant survives reopen").toBe(true);
    expect(reopened.evaluateAccess("new-writer", ORG, "read").allowed).toBe(true);
    expect(reopened.evaluateAccess("steady-reader", ORG, "read").allowed).toBe(true);
    expect(reopened.evaluateAccess("prior-reader", ORG, "read").allowed).toBe(tail !== "torn-json");
    const records = createManagedMemoryStore({ rootDir: dir }).loadGrantOps();
    expect(records.map((record) => record.principalId)).toEqual([
      "steady-reader", ...(tail === "torn-json" ? [] : ["prior-reader"]), "new-writer"
    ]);
    expectOnlyAppend(file, before, records.at(-1));
  });

  it.each(["named", "all"] as const)("retains an acknowledged %s revoke after reopen", (kind) => {
    const dir = root();
    const service = open(dir);
    service.addNode(ADMIN, { path: ORG });
    service.grant(ADMIN, ORG, "steady-reader", ["read"]);
    service.grant(ADMIN, ORG, "revoked-writer", ["read", "write"]);
    const file = join(dir, "memory-service", "grants.jsonl");
    const before = seedTail(file, tail, () => { service.grant(ADMIN, ORG, "prior-reader", ["read"]); });

    expect(service.evaluateAccess("revoked-writer", ORG, "write").allowed).toBe(true);
    service.revoke(ADMIN, ORG, "revoked-writer", kind === "named" ? ["write"] : undefined);
    expect(service.evaluateAccess("revoked-writer", ORG, "write").allowed, "revoke returned and is effective in memory").toBe(false);

    const reopened = open(dir);
    expect(reopened.evaluateAccess("revoked-writer", ORG, "write").allowed, "acknowledged revoke survives reopen").toBe(false);
    expect(reopened.evaluateAccess("revoked-writer", ORG, "read").allowed).toBe(kind === "named");
    expect(reopened.evaluateAccess("steady-reader", ORG, "read").allowed).toBe(true);
    expect(reopened.evaluateAccess("prior-reader", ORG, "read").allowed).toBe(tail !== "torn-json");
    const records = createManagedMemoryStore({ rootDir: dir }).loadGrantOps();
    expect(records.map((record) => record.op)).toEqual([
      "grant", "grant", ...(tail === "torn-json" ? [] : ["grant"]), "revoke"
    ]);
    expectOnlyAppend(file, before, records.at(-1));
  });
});

describe("managed memory append controls", () => {
  it.each(["new", "empty"] as const)("replays node, grant and revoke using %s logs without leading separators", (kind) => {
    const dir = root();
    const treeFile = join(dir, "memory-service", "tree.jsonl");
    const grantFile = join(dir, "memory-service", "grants.jsonl");
    if (kind === "empty") {
      mkdirSync(join(dir, "memory-service"));
      writeFileSync(treeFile, "", { mode: 0o600 });
      writeFileSync(grantFile, "", { mode: 0o600 });
    }
    const service = open(dir);
    service.addNode(ADMIN, { path: ORG });
    service.grant(ADMIN, ORG, "control-writer", ["read", "write"]);
    service.revoke(ADMIN, ORG, "control-writer", ["write"]);

    const reopened = open(dir);
    expect(reopened.tree.has(ORG)).toBe(true);
    expect(reopened.evaluateAccess("control-writer", ORG, "read").allowed).toBe(true);
    expect(reopened.evaluateAccess("control-writer", ORG, "write").allowed).toBe(false);
    const store = createManagedMemoryStore({ rootDir: dir });
    expectOnlyAppend(treeFile, Buffer.alloc(0), store.loadNodeOps()[0]);
    const expectedGrants = store.loadGrantOps().map((record) => `${JSON.stringify(record)}\n`).join("");
    expect(readFileSync(grantFile).equals(Buffer.from(expectedGrants)), "no extra separator in healthy grants log").toBe(true);
    if (process.platform !== "win32") {
      for (const file of [treeFile, grantFile]) expect(statSync(file).mode & 0o777).toBe(0o600 & ~process.umask());
    }
  });

  it.skipIf(process.platform === "win32")("preserves the existing log modes and bytes when separating tails", () => {
    const dir = root();
    const service = open(dir);
    service.addNode(ADMIN, { path: ORG });
    service.grant(ADMIN, ORG, "mode-reader", ["read"]);
    const treeFile = join(dir, "memory-service", "tree.jsonl");
    const grantFile = join(dir, "memory-service", "grants.jsonl");
    for (const file of [treeFile, grantFile]) {
      chmodSync(file, 0o640);
      truncateSync(file, statSync(file).size - 1);
    }
    const beforeTree = readFileSync(treeFile);
    const beforeGrants = readFileSync(grantFile);
    service.addNode(ADMIN, { path: ADDED });
    service.grant(ADMIN, ORG, "mode-writer", ["write"]);
    const store = createManagedMemoryStore({ rootDir: dir });
    expectOnlyAppend(treeFile, beforeTree, store.loadNodeOps().at(-1));
    expectOnlyAppend(grantFile, beforeGrants, store.loadGrantOps().at(-1));
    for (const file of [treeFile, grantFile]) expect(statSync(file).mode & 0o777).toBe(0o640);
  });

  it("separates a new record without reconstructing previously concatenated grants or revokes", () => {
    const dir = root();
    const service = open(dir);
    service.addNode(ADMIN, { path: ORG });
    service.grant(ADMIN, ORG, "historical-writer", ["write"]);
    service.grant(ADMIN, ORG, "lost-reader", ["read"]);
    service.revoke(ADMIN, ORG, "historical-writer");
    const file = join(dir, "memory-service", "grants.jsonl");
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    const damaged = Buffer.from(`${lines[0]}\n${lines[1]}${lines[2]}`);
    writeFileSync(file, damaged);

    const beforeAppend = open(dir);
    expect(beforeAppend.evaluateAccess("historical-writer", ORG, "write").allowed).toBe(true);
    expect(beforeAppend.evaluateAccess("lost-reader", ORG, "read").allowed).toBe(false);
    beforeAppend.grant(ADMIN, ORG, "later-reader", ["read"]);

    const reopened = open(dir);
    expect(reopened.evaluateAccess("later-reader", ORG, "read").allowed, "only the newly acknowledged grant is recovered").toBe(true);
    expect(reopened.evaluateAccess("historical-writer", ORG, "write").allowed).toBe(true);
    expect(reopened.evaluateAccess("lost-reader", ORG, "read").allowed).toBe(false);
    const records = createManagedMemoryStore({ rootDir: dir }).loadGrantOps();
    expect(records.map((record) => record.principalId)).toEqual(["historical-writer", "later-reader"]);
    expectOnlyAppend(file, damaged, records.at(-1));
  });
});
