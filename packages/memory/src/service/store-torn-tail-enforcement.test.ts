import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createMemoryEventLog, type MemoryEvent } from "../event-log/index.js";
import { ManagedMemoryError } from "./errors.js";
import { createMemoryScopeTree } from "./scope-tree.js";
import { createManagedMemoryService, type ManagedMemoryService } from "./service.js";
import { createManagedMemoryStore } from "./store.js";

const ADMIN = "enforcement-admin";
const WRITER = "enforcement-writer";
const STEADY = "enforcement-steady";
const PRIOR = "enforcement-prior";
const ORG = "org:enforcement-fixture";
const AT = "2026-07-01T00:00:00.000Z";
const tails = ["torn-json", "unterminated-valid", "terminated"] as const;
const starts = ["running-service", "damaged-load"] as const;
const revokes = ["named-write", "full"] as const;
const roots: string[] = [];

function open(rootDir: string): ManagedMemoryService {
  return createManagedMemoryService({
    eventLog: createMemoryEventLog({ filePath: join(rootDir, "memory.jsonl") }),
    tree: createMemoryScopeTree({ now: () => AT }), rootDir, superAdminIds: [ADMIN], now: () => AT
  });
}

function write(service: ManagedMemoryService, principal: string, text: string): MemoryEvent {
  const event = service.write({ id: principal, kind: "user" }, ORG, {
    kind: "observe", content: { text }, recordedAt: AT
  });
  expect(event.content?.text === text, "successful public write returns the seeded content").toBe(true);
  expect(event.producer.id).toBe(principal);
  expect(event.scope.id).toBe(ORG);
  return event;
}

function expectRead(service: ManagedMemoryService, principal: string, event: MemoryEvent): void {
  const entries = service.read(principal, { node: ORG, recursive: false }).entries;
  expect(entries.some((entry) => entry.eventId === event.id && entry.text === event.content?.text && !entry.redacted),
    "public read returns the exact acknowledged nonempty content event").toBe(true);
}

function expectDenied(operation: () => unknown): void {
  let error: unknown;
  try { operation(); } catch (caught) { error = caught; }
  expect(error instanceof ManagedMemoryError, "public operation must throw a managed-memory error").toBe(true);
  expect((error as ManagedMemoryError | undefined)?.code, "only the exact access-denied code satisfies this oracle").toBe("MMS_ACCESS_DENIED");
}

function expectEnforcement(service: ManagedMemoryService, kind: typeof revokes[number], seeded: MemoryEvent): void {
  expect(service.tree.has(ORG), "denial must not be caused by a missing scope").toBe(true);
  expectDenied(() => service.write({ id: WRITER, kind: "user" }, ORG, {
    kind: "observe", content: { text: "enforcement denied write" }, recordedAt: AT
  }));
  if (kind === "full") {
    expectDenied(() => service.read(WRITER, { node: ORG, recursive: false }));
  } else {
    expectRead(service, WRITER, seeded);
  }
  // Same node and input shape with an unaffected non-admin rules out blanket denial or bad input.
  expectRead(service, STEADY, seeded);
  const positive = write(service, STEADY, "enforcement unaffected write");
  expectRead(service, STEADY, positive);
  if (kind === "named-write") expectRead(service, WRITER, positive);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.each(starts)("service public enforcement %s", (start) => {
  describe.each(tails)("after %s tail", (tail) => {
    it.each(revokes)("ENFORCE acknowledges %s revoke and denies real operations after reload", (kind) => {
      const rootDir = mkdtempSync(join(tmpdir(), "omega-tail-enforcement-"));
      roots.push(rootDir);
      const first = open(rootDir);
      first.addNode(ADMIN, { path: ORG });
      first.grant(ADMIN, ORG, STEADY, ["read", "write"]);
      first.grant(ADMIN, ORG, WRITER, ["read", "write"]);
      const seeded = write(first, WRITER, "enforcement original content");
      expectRead(first, WRITER, seeded);
      expectRead(first, STEADY, seeded);
      const healthy = write(first, STEADY, "enforcement original unaffected content");
      expectRead(first, WRITER, healthy);

      const file = join(rootDir, "memory-service", "grants.jsonl");
      if (tail === "torn-json") {
        appendFileSync(file, Buffer.concat([Buffer.from('{"unfinished":"'), Buffer.from([0xe2, 0x82])]));
      } else {
        first.grant(ADMIN, ORG, PRIOR, ["read"]);
        if (tail === "unterminated-valid") truncateSync(file, statSync(file).size - 1);
      }
      const before = readFileSync(file);
      // The damaged-load arm mirrors startup -> surviving grant -> acknowledged revoke -> second load.
      const actor = start === "damaged-load" ? open(rootDir) : first;
      expectRead(actor, WRITER, seeded);
      const afterFault = write(actor, WRITER, "enforcement grant effective after fault");
      expectRead(actor, WRITER, afterFault);
      expectRead(actor, STEADY, afterFault);
      if (tail !== "torn-json") expectRead(actor, PRIOR, seeded);
      expect(readFileSync(file).equals(before), "load and content operations do not repair the damaged ACL log").toBe(true);

      expect(actor.revoke(ADMIN, ORG, WRITER, kind === "named-write" ? ["write"] : undefined),
        "admin revoke returns normally before denial is examined").toBeUndefined();
      expectEnforcement(actor, kind, seeded);

      const reopened = open(rootDir);
      expectEnforcement(reopened, kind, seeded);
      expectRead(reopened, STEADY, afterFault);
      if (tail !== "torn-json") expectRead(reopened, PRIOR, seeded);
      const records = createManagedMemoryStore({ rootDir }).loadGrantOps();
      expect(records.map((record) => record.op)).toEqual([
        "grant", "grant", ...(tail === "torn-json" ? [] : ["grant"]), "revoke"
      ]);
      const last = records.at(-1);
      expect(last?.principalId).toBe(WRITER);
      expect(last?.rights).toEqual(kind === "named-write" ? ["write"] : undefined);
      const fence = before[before.length - 1] === 0x0a ? "" : "\n";
      expect(readFileSync(file).equals(Buffer.concat([before, Buffer.from(`${fence}${JSON.stringify(last)}\n`)])),
        "old ACL bytes remain exact and only the separated acknowledged revoke is appended").toBe(true);
    });
  });
});
