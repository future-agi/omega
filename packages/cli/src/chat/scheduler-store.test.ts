import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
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

describe("a scheduled-task file with one id twice", () => {
  const [first, second, third] = ["first", "second", "third"].map((prompt) => ({ ...sample, prompt, id: prompt === "third" ? "sch_3" : "sch_twice" })) as [ScheduledTask, ScheduledTask, ScheduledTask];
  function twice() {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-sched-twice-"));
    const env = { OMEGA_HOME: path.join(dir, "home") } as NodeJS.ProcessEnv;
    const root = path.join(dir, "project");
    const file = resolveScheduledTaskStorePath(root);
    recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "s", env });
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify([first, second]));
    return { dir, file, store: () => workspaceScheduledTaskStore(root, env) };
  }

  it("keeps both when another task is saved", () => {
    const { dir, file, store } = twice();
    try {
      store().save([...store().load(), third]);
      expect(new FileScheduledTaskStore(file).load()).toEqual([first, second, third]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("keeps both, in their place, while the file cannot be written", () => {
    const { dir, file, store } = twice();
    const cancelled = { ...second, status: "cancelled" as const };
    try {
      chmodSync(path.dirname(file), 0o555);
      store().save([...store().load(), third]);
      expect(store().load()).toEqual([first, second, third]);
      store().save([first, cancelled, third]);
      expect(store().load()).toEqual([first, cancelled, third]);
      chmodSync(path.dirname(file), 0o755);
      store();
      expect(new FileScheduledTaskStore(file).load()).toEqual([first, cancelled, third]);
    } finally {
      chmodSync(path.dirname(file), 0o755);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a scheduled-task file that cannot be written", () => {
  // The folder is read-only, so the file in it can be read and not replaced. Root and Windows ignore the mode.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("keeps new schedules and changes for this process, says so once, and writes them when it can", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-sched-unwritable-"));
    const env = { OMEGA_HOME: path.join(dir, "home") } as NodeJS.ProcessEnv;
    const root = path.join(dir, "project");
    const file = resolveScheduledTaskStorePath(root);
    const inFile = { ...sample, id: "sch_in_file" };
    const said: string[] = [];
    const store = () => workspaceScheduledTaskStore(root, env, (text) => said.push(text));
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify([inFile]));
      store().save([sample]); // before the folder is trusted
      chmodSync(path.dirname(file), 0o555);
      recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "s", env });
      expect(store().load()).toEqual([inFile, sample]);
      expect(said).toEqual([`Schedules can not be saved in ${file} (EACCES). New ones and changes hold for this chat only.`]);
      store().save([{ ...inFile, status: "cancelled" }, sample]);
      expect(store().load()).toEqual([{ ...inFile, status: "cancelled" }, sample]);
      expect(said).toHaveLength(1);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([inFile]);
      chmodSync(path.dirname(file), 0o755);
      store();
      expect(new FileScheduledTaskStore(file).load()).toEqual([{ ...inFile, status: "cancelled" }, sample]);
    } finally {
      chmodSync(path.dirname(file), 0o755);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
