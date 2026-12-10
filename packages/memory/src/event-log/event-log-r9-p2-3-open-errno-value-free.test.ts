/**
 * r9 P2-3: an event-log open (or the create of its directory) that fails with an errno is rethrown value-free. The store path, the log's
 * name and any byte of the log stay out of the error's message, `String(err)`, the first line of its stack and its own enumerable properties;
 * the error carries a stable code, and the errno code is kept (without the path) in `details.errno`. Synthetic fixtures (Ana); canary
 * ERASURE_CANARY_1; the real filesystem.
 */
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog } from "./index.js";
import { persistEvent } from "./persistence.js";
import type { MemoryEvent } from "./types.js";

let top: string | undefined;
afterEach(async () => {
  if (top !== undefined) await rm(top, { recursive: true, force: true });
  top = undefined;
});

const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
const CANARY = "ERASURE_CANARY_1";

async function fresh(): Promise<{ dir: string; file: string }> {
  top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r9-p2-3-")));
  const dir = path.join(top, "ana-private-store", "logs");
  mkdirSync(dir, { recursive: true });
  return { dir, file: path.join(dir, "events.jsonl") };
}

function anEvent(): MemoryEvent {
  return createMemoryEventLog().append({ kind: "claim", scope, producer, content: { text: `Ana keeps the ferns ${CANARY}` } });
}

function caught(run: () => unknown): unknown {
  try { run(); } catch (error) { return error; }
  throw new Error("expected the call to throw");
}

/** Every surface a caller or a log line can print. */
function surfaces(error: unknown): string[] {
  const err = error as Error;
  const own: Record<string, unknown> = {};
  for (const key of Object.keys(err)) own[key] = (err as unknown as Record<string, unknown>)[key];
  return [
    `message: ${String(err.message)}`,
    `String: ${String(err)}`,
    `stack[0]: ${String(err.stack ?? "").split("\n")[0]}`,
    `own: ${JSON.stringify(own)}`
  ];
}

function expectValueFree(error: unknown, errno: string | readonly string[]): void {
  const leaks = surfaces(error).filter((text) => text.includes(top!) || text.includes("ana-private-store") || text.includes("events.jsonl") || text.includes(CANARY));
  expect(leaks, `the error names the store path or the log content: ${leaks.join(" | ")}`).toEqual([]);
  const { code, details } = error as { code?: unknown; details?: { errno?: unknown } };
  expect(typeof code === "string" && /^(MEV|MEM)_[A-Z_]+$/.test(code), `stable code, got ${String(code)}`).toBe(true);
  expect(typeof errno === "string" ? [errno] : errno, "errno kept without the path").toContain(details?.errno);
}

describe("r9 P2-3: an event-log open that fails with an errno is value-free", () => {
  it("persistEvent on an events.jsonl that is a directory (EISDIR)", async () => {
    const { file } = await fresh();
    const event = anEvent();
    mkdirSync(file);
    expectValueFree(caught(() => persistEvent(file, event, false, () => undefined)), "EISDIR");
  });

  it("append on a constructed log whose events.jsonl was replaced by a directory (EISDIR)", async () => {
    const { file } = await fresh();
    const log = createMemoryEventLog({ filePath: file, fsync: false });
    log.append({ kind: "claim", scope, producer, content: { text: `Ana keeps the orchids ${CANARY}` } });
    rmSync(file);
    mkdirSync(file);
    expectValueFree(caught(() => log.append({ kind: "claim", scope, producer, content: { text: `Ana keeps the moss ${CANARY}` } })), "EISDIR");
  });

  it("persistEvent whose log directory is a regular file (the directory create fails)", async () => {
    const { dir } = await fresh();
    rmSync(dir, { recursive: true });
    writeFileSync(dir, `not a directory ${CANARY}\n`);
    const error = caught(() => persistEvent(path.join(dir, "events.jsonl"), anEvent(), false, () => undefined));
    expectValueFree(error, ["EEXIST", "ENOTDIR"]);
  });

  it("persistEvent on an events.jsonl that this process may not open (EACCES)", async () => {
    const { file } = await fresh();
    writeFileSync(file, "");
    chmodSync(file, 0o000);
    const root = typeof process.getuid === "function" && process.getuid() === 0;
    const error = (() => { try { persistEvent(file, anEvent(), false, () => undefined); return undefined; } catch (thrown) { return thrown; } })();
    chmodSync(file, 0o600);
    if (root) { expect(error).toBeUndefined(); return; } // root opens a 0000 file: nothing to check for this errno
    expectValueFree(error, "EACCES");
  });
});
