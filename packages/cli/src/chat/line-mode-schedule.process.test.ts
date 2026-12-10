import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dirname, "../../dist/index.js");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Real `omega chat --classic` process on a pipe; lines are written at the given delays (ms after the previous). */
async function chat(dir: string, steps: readonly (readonly [number, string])[]): Promise<string> {
  // The workspace's `.omega/scheduled-tasks.json` is read and drained only in a trusted folder.
  const p = spawn(process.execPath, [CLI, "chat", "--backend", "echo", "--classic", "--workspace", dir, "--trust-directory", "trusted"], {
    cwd: dir,
    env: { ...process.env, HOME: dir, OMEGA_NO_UPDATE_CHECK: "1" },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  const done = new Promise<void>((r) => p.on("close", () => r()));
  for (const [delay, line] of steps) {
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
      [3_500, "tick-one"],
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
