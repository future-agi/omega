import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { expect, it } from "vitest";
const exec = promisify(execFile);
const bin = fileURLToPath(new URL("../dist/index.js", import.meta.url));
it("forwards omega agents to the same safe application factory in the actual CLI", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-agents-forward-"));
  const env = { HOME: root, XDG_CONFIG_HOME: root, GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"), PATH: path.dirname(process.execPath), OMEGA_NO_UPDATE_CHECK: "1" };
  try {
    expect((await exec(process.execPath, [bin, "agents", "--help"], { env })).stdout).toContain("--max-model-calls");
    await expect(exec(process.execPath, [bin, "agents", "run", "hello", "--workspace", root], { env })).rejects.toMatchObject({ code: 2 });
    const result = await exec(process.execPath, [bin, "agents", "run", "hello plumbing", "--model", "echo", "--workspace", root, "--json"], { env });
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "completed", output: "Echo: hello plumbing", modelCalls: 1, toolCalls: 0 });
    const streamed = await exec(process.execPath, [bin, "agents", "run", "hello events", "--model", "echo", "--workspace", root, "--stream"], { env });
    const events = streamed.stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(events.some((event) => event.type === "model")).toBe(true);
    expect(events.at(-1).type).toBe("finish");
  } finally { await rm(root, { recursive: true, force: true }); }
}, 20_000);
