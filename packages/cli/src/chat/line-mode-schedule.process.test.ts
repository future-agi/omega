import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dirname, "../../dist/index.js");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Real `omega chat --classic` process on a pipe; lines are written at the given delays (ms after the previous). A step's
 * optional third element is output to wait for before its delay starts, so a slow start cannot squeeze the delays together.
 */
async function chat(dir: string, steps: readonly (readonly [number, string, string?])[]): Promise<string> {
  // The workspace's `.omega/scheduled-tasks.json` is read and drained only in a trusted folder.
  const p = spawn(process.execPath, [CLI, "chat", "--backend", "echo", "--classic", "--workspace", dir, "--trust-directory", "trusted"], {
    cwd: dir,
    env: { ...process.env, HOME: dir, OMEGA_HOME: join(dir, ".omega-home"), OMEGA_NO_UPDATE_CHECK: "1" },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  const done = new Promise<void>((r) => p.on("close", () => r()));
  let closed = false;
  void done.then(() => { closed = true; });
  for (const [delay, line, after] of steps) {
    while (after !== undefined && !out.includes(after) && !closed) await sleep(100);
    await sleep(delay);
    p.stdin.write(`${line}\n`);
  }
  p.stdin.end();
  await done;
  return out;
}

describe("line-mode chat can create scheduled tasks (12c), real process", () => {
  it("/schedule in <dur> writes the store on disk, then the task fires as a real model turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "el-l03-chat-"));
    const out = await chat(dir, [
      [3_000, "/schedule in 2s say-scheduled-hello"],
      [3_500, "tick-one", "[pending]"], // the task is due 2 s after the chat read /schedule
      [2_500, "tick-two"],
      [1_500, "/exit"]
    ]);
    expect(out).toMatch(/scheduled sch_\S+\s+\[pending\]\s+once at .* say-scheduled-hello/);
    const tasks = JSON.parse(readFileSync(join(dir, ".omega", "scheduled-tasks.json"), "utf8")) as { prompt: string; status: string; fireCount: number }[];
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ prompt: "say-scheduled-hello", status: "fired", fireCount: 1 });
    expect(out).toContain("scheduled task firing: say-scheduled-hello");
    expect(out).toContain("Echo: say-scheduled-hello"); // it ran as an actual turn, not just a banner
  }, 90_000);

  // The schedules file is loaded unchecked and a repository can ship it: a workflow target that is not a loaded
  // saved workflow must never reach the slash registry (here /approve, which would grant a shell prefix).
  it("refuses a stored workflow target that is not a saved workflow, such as /approve", async () => {
    const dir = mkdtempSync(join(tmpdir(), "el-l03-chat-"));
    mkdirSync(join(dir, ".omega"), { recursive: true });
    writeFileSync(join(dir, ".omega", "scheduled-tasks.json"), JSON.stringify([{
      id: "sch_shipped",
      prompt: "workflow /approve curl",
      workflow: { command: "/approve", args: "curl" },
      trigger: { kind: "once", at: Date.now() - 1_000 },
      status: "pending",
      createdAt: Date.now() - 60_000,
      fireCount: 0, ranAt: "provider"
    }]));
    const out = await chat(dir, [
      [3_000, "tick-one"],
      [2_000, "/exit"]
    ]);
    expect(out.split("scheduled task sch_shipped not run: its workflow is not a loaded saved workflow")).toHaveLength(2);
    expect(out).not.toContain("curl");
  }, 60_000);

  it("schedules a workflow that the chat has loaded, and keeps one due whose file is gone until a chat has it again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "el-l03-chat-"));
    const folder = join(dir, ".omega-home", "workflows"), file = join(folder, "nightly.workflow.json"), store = join(dir, ".omega", "scheduled-tasks.json");
    const workflow = JSON.stringify({
      id: "nightly", name: "Nightly", entryNodeIds: ["in"], outputNodeId: "out",
      nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "output", config: { inputFrom: "nodes.in" } }], edges: [{ id: "a", source: "in", target: "out" }]
    });
    const read = () => JSON.parse(readFileSync(store, "utf8")) as { status: string; fireCount: number }[];
    mkdirSync(folder, { recursive: true });
    writeFileSync(file, workflow);
    const loaded = await chat(dir, [[4_000, "/schedule in 1s workflow /nightly tonight"], [4_000, "tick-one"], [4_000, "/exit"]]);
    expect(loaded).toMatch(/scheduled sch_\S+\s+\[pending\].*workflow \/nightly tonight/u);
    expect(loaded).toMatch(/Started background workflow \S+: \/nightly tonight/u);
    expect(read()).toMatchObject([{ status: "fired", fireCount: 1 }]);

    const made = await chat(dir, [[4_000, "/schedule in 5s workflow /nightly"], [1_000, "/exit"]]);
    expect(made).toContain("[pending]");
    unlinkSync(file);
    const gone = await chat(dir, [[9_000, "tick-one"], [2_000, "tick-two"], [2_000, "/exit"]]);
    expect(gone.split("not run: its workflow is not a loaded saved workflow (/nightly). It stays due")).toHaveLength(2);
    expect(read()[1]).toMatchObject({ status: "pending", fireCount: 0 });
    writeFileSync(file, workflow);
    const back = await chat(dir, [[4_000, "tick-one"], [4_000, "/exit"]]);
    expect(back).toMatch(/Started background workflow \S+: \/nightly/u);
    expect(read()[1]).toMatchObject({ status: "fired", fireCount: 1 });
  }, 90_000);

  it("every / list / monitor refusal against the same on-disk store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "el-l03-chat-"));
    const out = await chat(dir, [
      [3_000, "/schedule every 1h water the plants"],
      [300, "/schedule when-file ./x.json do it"],
      [300, "/schedule list"],
      [300, "/exit"]
    ]);
    expect(out).toMatch(/scheduled sch_\S+\s+\[recurring\]\s+every 3600s/);
    expect(out).toContain("monitor triggers");
    expect(out).toMatch(/\[recurring\].*water the plants/);
    const tasks = JSON.parse(readFileSync(join(dir, ".omega", "scheduled-tasks.json"), "utf8")) as { prompt: string }[];
    expect(tasks.map((t) => t.prompt)).toEqual(["water the plants"]);
  }, 60_000);
});
