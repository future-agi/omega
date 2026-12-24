import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileScheduledTaskStore, resolveScheduledTaskStorePath, workspaceScheduledTaskStore } from "./scheduler-store.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import type { ScheduledTask } from "./scheduler.js";

const sample: ScheduledTask = {
  id: "sch_1",
  prompt: "do it",
  trigger: { kind: "once", at: 123 },
  status: "pending",
  createdAt: 1,
  fireCount: 0
};

describe("FileScheduledTaskStore", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "omega-sched-store-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("round-trips tasks through the .omega path", () => {
    const file = resolveScheduledTaskStorePath(dir);
    expect(file).toBe(path.join(dir, ".omega", "scheduled-tasks.json"));
    const store = new FileScheduledTaskStore(file);
    expect(store.load()).toEqual([]); // missing file → empty
    store.save([sample]);
    expect(new FileScheduledTaskStore(file).load()).toEqual([sample]); // fresh instance reads it back
  });

  it("a corrupt file reads as empty (never crashes the session)", () => {
    const file = resolveScheduledTaskStorePath(dir);
    new FileScheduledTaskStore(file).save([sample]); // creates the dir
    writeFileSync(file, "{ not json", "utf8");
    expect(new FileScheduledTaskStore(file).load()).toEqual([]);
  });

  it("a non-array JSON reads as empty", () => {
    const file = path.join(dir, "x.json");
    writeFileSync(file, JSON.stringify({ not: "an array" }), "utf8");
    expect(new FileScheduledTaskStore(file).load()).toEqual([]);
  });

  it("save pretty-prints (human-inspectable)", () => {
    const file = path.join(dir, "p.json");
    new FileScheduledTaskStore(file).save([sample]);
    expect(readFileSync(file, "utf8")).toContain("\n  "); // indented
  });
});

describe("a scheduled-task file that cannot be read", () => {
  it("keeps the schedules made before the folder was trusted until they can be added to it", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-sched-unreadable-"));
    try {
      const env = { OMEGA_HOME: path.join(dir, "home") } as NodeJS.ProcessEnv;
      const root = path.join(dir, "project");
      const file = resolveScheduledTaskStorePath(root);
      mkdirSync(file, { recursive: true }); // a folder in the place of the file
      workspaceScheduledTaskStore(root, env).save([sample]);
      recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "s", env });
      expect(() => workspaceScheduledTaskStore(root, env)).toThrow(/^the scheduled tasks can not be read: E/u);
      expect(() => workspaceScheduledTaskStore(root, env)).toThrow(file);
      rmSync(file, { recursive: true });
      expect(workspaceScheduledTaskStore(root, env).load()).toEqual([sample]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
