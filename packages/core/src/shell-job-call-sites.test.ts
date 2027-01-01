// The `shell` tool of a chat: a command that a person moves to the background, and a job in a terminal.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  type JsonObject,
  LocalSandbox,
  RUN_SHELL_JOBS,
  createBaselineBashTools,
  createRunShellJobs,
  type ToolExecutionContext,
} from "./index.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-shell-call-sites-")));
const jobs = createRunShellJobs({ persistent: true });
afterEach(async () => {
  for (const { jobId } of jobs.list()) await jobs.stop(jobId);
});
afterAll(async () => {
  await jobs.reap();
  rmSync(root, { recursive: true, force: true });
});

const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto" });
const isConfined = sandbox.describeConfinement().shell.writeConfinement === "enforced";
const context = { sandbox, [RUN_SHELL_JOBS]: jobs } as unknown as ToolExecutionContext;
const policy = { mode: "always", reason: "asked" } as const;
const tools = new Map(
  createBaselineBashTools({
    backgroundJobs: true,
    backgroundInput: true,
    allowNetwork: false,
    shellApproval: policy,
  }).map((tool) => [tool.name, tool]),
);
const call = async (name: string, input: JsonObject) =>
  (await tools.get(name)!.execute(input, context)) as JsonObject;

describe.skipIf(process.platform === "win32")("the shell tool of a chat", () => {
  it("returns the job a running command became", async () => {
    const running = call("shell", { command: "echo up; sleep 30", timeoutMs: 20_000 });
    for (let tries = 0; tries < 200 && jobs.foreground().length === 0; tries += 1)
      await new Promise((resolve) => setTimeout(resolve, 25));
    await new Promise((resolve) => setTimeout(resolve, 700));
    const { jobId } = jobs.moveToBackground();
    expect(await running).toMatchObject({ movedToBackground: true, jobId, stdout: "up\n" });
    expect(jobs.list()).toMatchObject([{ jobId, state: "running" }]);
  });

  it("still gives an ordinary result when nobody moves it", async () => {
    expect(await call("shell", { command: "echo out; exit 3" })).toMatchObject({
      exitCode: 3,
      timedOut: false,
      stdout: "out\n",
    });
    expect(await call("shell", { command: "sleep 30", timeoutMs: 300 })).toMatchObject({
      timedOut: true,
    });
    expect(jobs.foreground()).toEqual([]);
  });

  it.runIf(isConfined)("opens a terminal inside the confined shell", async () => {
    const started = await call("shell", {
      command: "test -t 0 && printf 'name? '; read n; echo \"hello $n\"",
      background: true,
      tty: true,
    });
    expect(started).toMatchObject({ state: "running", acceptsInput: true, stdout: "name? " });
    const said = await call("shell_input", { jobId: started.jobId!, text: "omega\n" });
    expect(said.stdout).toContain("hello omega\n");
  });

  it("asks for shell_input as the host asks for shell", () => {
    expect(tools.get("shell_input")!.annotations?.approval).toEqual(policy);
  });
});
