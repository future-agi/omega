/** Scheduled tasks and processes of their own: each due time runs once, whoever looks first, and also when that one is killed. */
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ScheduledTask } from "./scheduler.js";

const built = (name: string): string =>
  pathToFileURL(path.resolve(import.meta.dirname, `../../dist/chat/${name}.js`)).href;
/** One window or daemon: it waits for the word to begin, runs what is due, and writes down each run as it begins. */
const program = `
import { appendFileSync, existsSync } from "node:fs";
const [file, effects, go, holds] = process.argv.slice(2);
const { drainDueScheduledTaskStore, ScheduledRuns } = await import(${JSON.stringify(built("scheduler"))});
const { FileScheduledTaskStore } = await import(${JSON.stringify(built("scheduler-store"))});
const { processIsGone } = await import(${JSON.stringify(built("live-sessions"))});
const store = new FileScheduledTaskStore(file), runs = new ScheduledRuns();
console.log("ready");
while (!existsSync(go)) await new Promise((done) => setTimeout(done, 2));
for (const task of runs.cutOff(store, Date.now(), processIsGone)) appendFileSync(effects, "cut off " + task.id + "\\n");
await drainDueScheduledTaskStore({ store, runs, now: Date.now(), fire: async (task) => {
  appendFileSync(effects, "ran " + task.id + "\\n");
  if (holds === "holds") await new Promise((done) => setTimeout(done, 60_000));
} });
`;

let root: string;
const children: ChildProcess[] = [];
const at = (name: string): string => path.join(root, name);
const effects = (): string[] =>
  existsSync(at("effects")) ? readFileSync(at("effects"), "utf8").trim().split("\n") : [];
const task = (id: string, trigger: ScheduledTask["trigger"]): ScheduledTask => ({
  id,
  prompt: id,
  trigger,
  status: trigger.kind === "every" ? "recurring" : "pending",
  createdAt: 1,
  fireCount: 0,
});

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-schedule-restart-"));
  writeFileSync(at("window.mjs"), program);
});
afterEach(async () => {
  for (const child of children.splice(0))
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
  rmSync(root, { recursive: true, force: true });
});

const save = (tasks: readonly ScheduledTask[]): void =>
  writeFileSync(at("tasks.json"), JSON.stringify(tasks));
async function open(holds = ""): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    [at("window.mjs"), at("tasks.json"), at("effects"), at("go"), holds],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  children.push(child);
  await once(child.stdout!, "data");
  return child;
}
const letGo = (): void => writeFileSync(at("go"), "");

describe("scheduled tasks across processes", () => {
  it("run once each when several processes look at the same moment", async () => {
    const ids = Array.from({ length: 12 }, (_, index) => `t${index}`);
    save(ids.map((id) => task(id, { kind: "once", at: 1 })));
    const windows = await Promise.all([open(), open(), open(), open()]);
    letGo();
    await Promise.all(windows.map((window) => once(window, "exit")));
    expect(effects().sort()).toEqual(ids.map((id) => `ran ${id}`).sort());
  }, 60_000);

  it.each([
    ["once", { kind: "once", at: 1 }],
    ["every hour", { kind: "every", intervalMs: 3_600_000, nextAt: 1 }],
  ] as const)(
    "that run %s do not run again when the process is killed in the middle, and the next one says so",
    async (_name, trigger) => {
      save([task("nightly", trigger)]);
      const window = await open("holds");
      letGo();
      while (effects().length === 0) await new Promise((done) => setTimeout(done, 10));
      window.kill("SIGKILL");
      await once(window, "exit");
      await once(await open(), "exit");
      await once(await open(), "exit");
      expect(effects()).toEqual(["ran nightly", "cut off nightly"]); // told by one window, not by each
    },
    60_000,
  );
});
