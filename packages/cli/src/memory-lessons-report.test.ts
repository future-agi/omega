/**
 * Lesson hygiene — the operator surface, walked end to end through the real command dispatcher.
 *
 * `memory-expired-purge.test.ts` pins the mechanism. These tests pin the thing an operator actually
 * types, and the thing the acceptance walk quotes: that `stats` measures the store rather than
 * asserting about it, and that `purge-expired` without `--apply` cannot delete anything.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, recordOperationalLesson } from "@omega/core";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";
import { operationalLessonStats, renderLessonStats } from "./memory-lessons-report.js";

const dirs: string[] = [];
const DAY_MS = 24 * 60 * 60 * 1000;

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

/**
 * The live store's measured shape, rebuilt: seven distinct AVOID lessons, `workspace`-scoped,
 * importance 0.9, no expiry, inside a store of 22 records.
 */
async function legacyStorePath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-lessons-report-"));
  dirs.push(dir);
  const storePath = path.join(dir, "chat-memory.json");
  const store = new FileMemoryStore(storePath);
  for (const command of ["file_read", "file_list", "shell", "web_fetch", "git_status", "npm_test", "docker_ps"]) {
    await store.put({
      scope: "workspace",
      workspaceId: "ws-live",
      content: `AVOID: command \`${command}\` FAILED with error \`permission denied\` — try an alternative.`,
      tags: ["failure"],
      importance: 0.9,
      metadata: { protocol: "omega-embodied-failure-memory/v0", polarity: "failure", ok: false, toolName: command, toolCallId: `legacy-${command}` }
    });
  }
  for (let i = 0; i < 14; i += 1) {
    await store.put({
      scope: "workspace",
      workspaceId: "ws-live",
      content: `A thing a person wrote, number ${String(i)}.`,
      tags: ["note"],
      importance: 0.4
    });
  }
  // One piece of taught policy a person cared about. Before the sweep it is OUTRANKED by machine
  // chatter at 0.9, which is the defect stated as a number; after the sweep it is not.
  await store.put({
    scope: "workspace",
    workspaceId: "ws-live",
    content: "Always run the full gate before tagging a release.",
    tags: ["policy"],
    importance: 0.8
  });
  return storePath;
}

describe("omega memory lessons stats", () => {
  it("reports ambiguous and explicitly human records without calling them operational lessons", async () => {
    const storePath = await legacyStorePath();
    const store = new FileMemoryStore(storePath);
    const ambiguous = await store.put({ scope: "workspace", workspaceId: "ws-live", content: "AVOID: never deploy on Friday.", tags: ["policy"], importance: 0.9 });
    const human = await store.put({ scope: "workspace", workspaceId: "ws-live", content: "AVOID: do not change this human fact.", tags: ["user-fact"], importance: 0.9 });
    const before = await readFile(storePath, "utf8");
    const plan = await runMemoryCommand(["lessons", "plan", "--store", storePath, "--json"]);
    expect(plan.ambiguous).toEqual([{ id: ambiguous.id, reasons: ["missing or conflicting operational provenance; left unchanged"] }]);
    expect(plan.protectedHuman).toBe(1);
    expect(await readFile(storePath, "utf8")).toBe(before);
    await runMemoryCommand(["lessons", "sweep", "--agent-id", "a", "--store", storePath, "--json"]);
    const stats = await runMemoryCommand(["lessons", "stats", "--store", storePath, "--json"]);
    expect(stats).toMatchObject({ lessons: 7, native: 7, legacy: 0, ambiguous: 1, protectedHuman: 1 });
    const remaining = await new FileMemoryStore(storePath).list();
    expect(remaining).toContainEqual(ambiguous); expect(remaining).toContainEqual(human);
  });
  it("reports the legacy store's shape with a denominator, and names the next command", async () => {
    const storePath = await legacyStorePath();
    const json = await runMemoryCommand(["lessons", "stats", "--store", storePath, "--json"]);

    expect(json.records).toBe(22);
    expect(json.lessons).toBe(7);
    expect(json.distinct).toBe(7);
    expect(json.legacy).toBe(7);
    expect(json.native).toBe(0);
    expect(json.withoutExpiry).toBe(7);
    expect(json.scopes).toEqual({ workspace: 7 });
    expect(json.importance).toEqual({ "0.90": 7 });
    expect(json.maxLessonImportance).toBe(0.9);
    // The defect in one line: machine chatter outranks the taught policy sitting at 0.8, and is the
    // highest-ranked content in the whole store.
    expect(json.maxStoreImportance).toBe(0.9);

    const lines = renderLessonStats(await operationalLessonStats(new FileMemoryStore(storePath)), storePath);
    expect(lines.join("\n")).toContain("7 (31.8% of the store)");
    expect(lines.join("\n")).toContain("omega memory lessons plan");
  });

  it("shows a swept store as native, with every lesson demoted and carrying an expiry", async () => {
    const storePath = await legacyStorePath();
    await runMemoryCommand(["lessons", "sweep", "--agent-id", "agent-a", "--store", storePath, "--json"]);
    const json = await runMemoryCommand(["lessons", "stats", "--store", storePath, "--json"]);

    expect(json.legacy).toBe(0);
    expect(json.native).toBe(7);
    expect(json.withoutExpiry).toBe(0);
    expect(json.scopes).toEqual({ agent: 7 });
    expect(json.maxLessonImportance).toBeLessThanOrEqual(0.5);
    // A lesson no longer outranks everything a person wrote.
    expect(json.maxLessonImportance).toBeLessThan(json.maxStoreImportance);
  });
});

describe("omega memory lessons purge-expired", () => {
  async function storeWithExpiredLessons(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-lessons-purge-cli-"));
    dirs.push(dir);
    const storePath = path.join(dir, "chat-memory.json");
    const store = new FileMemoryStore(storePath);
    const longAgo = Date.now() - 60 * DAY_MS;
    for (const command of ["file_read", "shell"]) {
      await recordOperationalLesson(store, {
        content: `AVOID: command \`${command}\` FAILED.`,
        tags: ["failure"],
        importance: 0.9,
        agentId: "agent-a",
        now: () => longAgo
      });
    }
    await recordOperationalLesson(store, {
      content: "AVOID: command `git_status` FAILED.",
      tags: ["failure"],
      importance: 0.9,
      agentId: "agent-a"
    });
    return storePath;
  }

  it("without --apply it is a dry run, and the store's bytes do not change", async () => {
    const storePath = await storeWithExpiredLessons();
    const before = createHash("sha256").update(await readFile(storePath)).digest("hex");

    const json = await runMemoryCommand(["lessons", "purge-expired", "--store", storePath, "--json"]);
    expect(json.applied).toBe(false);
    expect(json.candidates).toHaveLength(2);
    expect(json.deleted).toBe(0);

    expect(createHash("sha256").update(await readFile(storePath)).digest("hex")).toBe(before);
  });

  it("with --apply the record count actually drops, and the live lesson stays", async () => {
    const storePath = await storeWithExpiredLessons();
    expect((await new FileMemoryStore(storePath).list())).toHaveLength(3);

    const json = await runMemoryCommand(["lessons", "purge-expired", "--apply", "--store", storePath, "--json"]);
    expect(json.applied).toBe(true);
    expect(json.deleted).toBe(2);
    expect(json.liveInScope).toBe(1);

    const remaining = await new FileMemoryStore(storePath).list();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.content).toContain("git_status");

    // Idempotent: nothing left to do.
    const second = await runMemoryCommand(["lessons", "purge-expired", "--apply", "--store", storePath, "--json"]);
    expect(second.deleted).toBe(0);
    expect(second.candidates).toHaveLength(0);
  });
});

async function runMemoryCommand(args: string[]): Promise<any> {
  const chunks: string[] = [];
  const io: MemoryCommandIo = {
    stdout: {
      write(chunk: string): void {
        chunks.push(chunk);
      }
    },
    stdin: emptyStdin()
  };
  await memoryCommand(args, io);
  return JSON.parse(chunks.join("")) as any;
}

async function* emptyStdin(): AsyncIterable<Buffer | string> {
  // No stdin content is needed for these command-path tests.
}
