/**
 * r9 P2-3 (verify follow-up): two more errno sources in the event-log open paths were rethrown raw with the store path: the link check before
 * an append (an lstat of the log name and its directory) and the read of an existing log when a log is built. Each is now value-free.
 * Synthetic fixtures (Ana); canary ERASURE_CANARY_2; the real filesystem; skipped checks for root are asserted as such.
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog } from "./index.js";
import { persistEvent } from "./persistence.js";

let top: string | undefined;
let restore: (() => void) | undefined;
afterEach(async () => {
  restore?.(); restore = undefined;
  if (top !== undefined) await rm(top, { recursive: true, force: true });
  top = undefined;
});

const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
const CANARY = "ERASURE_CANARY_2";
const root = typeof process.getuid === "function" && process.getuid() === 0;

async function fresh(): Promise<{ dir: string; file: string }> {
  top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r9-p2-3b-")));
  const dir = path.join(top, "ana-private-store", "logs");
  mkdirSync(dir, { recursive: true });
  return { dir, file: path.join(dir, "events.jsonl") };
}

function caught(run: () => unknown): unknown {
  try { run(); } catch (error) { return error; }
  return undefined;
}

function leaks(error: unknown): string[] {
  const err = error as Error;
  const own: Record<string, unknown> = {};
  for (const key of Object.keys(err)) own[key] = (err as unknown as Record<string, unknown>)[key];
  return [String(err.message), String(err), String(err.stack ?? "").split("\n")[0], JSON.stringify(own)]
    .filter((text) => text.includes(top!) || text.includes("ana-private-store") || text.includes("events.jsonl") || text.includes(CANARY));
}

function expectValueFree(error: unknown, errno: string): void {
  expect(error, "the call throws").toBeDefined();
  expect(leaks(error), "the error names the store path or the log content").toEqual([]);
  const { code, details } = error as { code?: unknown; details?: { errno?: unknown } };
  expect({ code, errno: details?.errno }).toEqual({ code: "MEV_INVALID_PERSISTENCE", errno });
}

describe("r9 P2-3b: the link check before an append and the read at build are value-free", () => {
  it("append after a first append, into a log directory without search permission (EACCES from lstat)", async () => {
    const { dir, file } = await fresh();
    const log = createMemoryEventLog({ filePath: file, fsync: false });
    log.append({ kind: "claim", scope, producer, content: { text: `Ana keeps the orchids ${CANARY}` } });
    chmodSync(dir, 0o600); restore = () => chmodSync(dir, 0o700);
    const error = caught(() => log.append({ kind: "claim", scope, producer, content: { text: `Ana keeps the moss ${CANARY}` } }));
    if (root) { expect(root).toBe(true); return; }
    expectValueFree(error, "EACCES");
  });

  it("persistEvent with a 300-character log name (ENAMETOOLONG from lstat)", async () => {
    const { dir } = await fresh();
    const event = createMemoryEventLog().append({ kind: "claim", scope, producer, content: { text: `Ana keeps the ferns ${CANARY}` } });
    expectValueFree(caught(() => persistEvent(path.join(dir, `events.jsonl${"e".repeat(300)}`), event, false, () => undefined)), "ENAMETOOLONG");
  });

  it("building a log over an events.jsonl this process may not read (EACCES from open)", async () => {
    const { file } = await fresh();
    writeFileSync(file, "");
    chmodSync(file, 0o000); restore = () => chmodSync(file, 0o600);
    const error = caught(() => createMemoryEventLog({ filePath: file, fsync: false }));
    if (root) { expect(root).toBe(true); return; }
    expectValueFree(error, "EACCES");
  });
});
