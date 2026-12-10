import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkQueue } from "./harness-os/process-queue/queue.js";
import { runWithPersistenceSyncIoForTest } from "./harness-os/runtime/persistence.js";

const roots: string[] = [];
const torn = '{"protocol":"omega-work-queue-event/v0","seq":1';
const job = (key: string) => ({ idempotencyKey: key, kind: "job", payload: {} });

function scratchFile(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-queue-tail-"));
  roots.push(root);
  return path.join(root, "queue.jsonl");
}

const open = (filePath: string, id = "accepted", durable = false) => createWorkQueue({
  filePath, durable, mintItemId: () => id, now: () => 1_000
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("work queue append boundaries", () => {
  it.each([false, true])("keeps an acknowledged enqueue after a torn tail (durable=%s)", (durable) => {
    const filePath = scratchFile();
    const seed = open(filePath, "seed", durable).enqueue(job("seed")).item;
    appendFileSync(filePath, torn);
    const before = readFileSync(filePath, "utf8");
    const queue = open(filePath, "accepted", durable);
    const writes: string[] = [];
    const accepted = runWithPersistenceSyncIoForTest({
      writeSync(fd, data, offset, length) {
        expect(existsSync(`${filePath}.lock`)).toBe(true);
        writes.push(data.subarray(offset, offset + length).toString("utf8"));
        return writeSync(fd, data, offset, length);
      }
    }, () => queue.enqueue(job("accepted")));
    expect(accepted.deduped).toBe(false);
    const event = queue.listEvents().at(-1);

    const reloaded = open(filePath);
    // This survival assertion is red on RC1: the accepted enqueue is glued to the fragment.
    expect(reloaded.get(accepted.item.id)).toEqual(accepted.item);
    expect(reloaded.get(seed.id)).toEqual(seed);
    expect(reloaded.listEvents().map((entry) => entry.seq)).toEqual([0, 1]);
    const appended = `\n${JSON.stringify(event)}\n`;
    expect(readFileSync(filePath, "utf8")).toBe(before + appended);
    expect(writes).toEqual([appended]);
    expect(existsSync(`${filePath}.lock`)).toBe(false);
  });

  it("writes RC1-identical bytes for a new file and a newline-terminated file", () => {
    const filePath = scratchFile();
    const seedQueue = open(filePath, "seed");
    seedQueue.enqueue(job("seed"));
    const seedLine = `${JSON.stringify(seedQueue.listEvents()[0])}\n`;
    expect(readFileSync(filePath, "utf8")).toBe(seedLine);
    const queue = open(filePath);
    queue.enqueue(job("accepted"));
    expect(readFileSync(filePath, "utf8")).toBe(seedLine + `${JSON.stringify(queue.listEvents()[1])}\n`);
  });

  it("leaves a torn file unchanged through boot, refresh, and getters without an append", () => {
    const filePath = scratchFile();
    const seed = open(filePath, "seed").enqueue(job("seed")).item;
    appendFileSync(filePath, torn);
    const before = readFileSync(filePath);
    const reloaded = open(filePath);
    reloaded.refresh();
    expect(reloaded.get(seed.id)).toEqual(seed);
    expect(reloaded.listEvents()).toHaveLength(1);
    expect(reloaded.size()).toBe(1);
    expect(readFileSync(filePath)).toEqual(before);
    expect(existsSync(`${filePath}.lock`)).toBe(false);
  });

  it("preserves a complete final event missing only its newline", () => {
    const filePath = scratchFile();
    const seedQueue = createWorkQueue({ mintItemId: () => "seed", now: () => 1_000 });
    const seed = seedQueue.enqueue(job("seed")).item;
    const before = JSON.stringify(seedQueue.listEvents()[0]);
    writeFileSync(filePath, before);
    const queue = open(filePath);
    expect(queue.get(seed.id)).toEqual(seed);
    expect(readFileSync(filePath, "utf8")).toBe(before);
    const accepted = queue.enqueue(job("accepted")).item;
    const reloaded = open(filePath);
    expect(reloaded.get(seed.id)).toEqual(seed);
    expect(reloaded.get(accepted.id)).toEqual(accepted);
  });
});
