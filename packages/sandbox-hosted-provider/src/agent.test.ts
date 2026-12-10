/**
 * An Omega agent whose tools run in a hosted sandbox, with a scripted model: keyless, against the
 * fake Daytona and fake E2B servers. The live twin is `agent.live.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCoreAgentToolkit, ToolRegistry, type AgentSpec, type JsonObject, type ToolExecutionContext } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { EXPECTED_OUTPUT, SCRIPTED_TURNS, runCodingTask } from "./coding-task.fixture.js";
import { createDaytonaSandbox, createE2BSandbox } from "./index.js";
import { startFakeDaytona, type FakeDaytona } from "./fake-daytona.fixture.js";
import { startFakeE2B, type FakeE2B } from "./fake-e2b.fixture.js";

let daytona: FakeDaytona;
let e2b: FakeE2B;
beforeAll(async () => {
  daytona = await startFakeDaytona();
  e2b = await startFakeE2B();
});
afterAll(async () => {
  await daytona.close();
  await e2b.close();
});

describe("an agent with a hosted sandbox", () => {
  it("writes, runs and reads a program through a Daytona sandbox, then deletes the machine", async () => {
    const sandbox = await createDaytonaSandbox({ apiKey: daytona.apiKey, apiUrl: daytona.url });
    try {
      const outcome = await runCodingTask(scriptedModel({ id: "scripted", turns: SCRIPTED_TURNS }), sandbox);
      expect(outcome.toolLines).toEqual(["write_file ok", "run_command ok", "read_file ok"]);
      expect(outcome.commandStdout).toBe(EXPECTED_OUTPUT);
      expect(outcome.finalText).toContain(EXPECTED_OUTPUT);
      expect(daytona.sandboxes.size).toBe(1);
    } finally {
      await sandbox.dispose?.();
    }
    expect(daytona.sandboxes.size).toBe(0);
  });

  it("does the same through an E2B sandbox", async () => {
    const sandbox = await createE2BSandbox({ apiKey: e2b.apiKey, apiUrl: e2b.url, envdUrl: (id) => `${e2b.url}/envd/${id}` });
    try {
      const outcome = await runCodingTask(scriptedModel({ id: "scripted", turns: SCRIPTED_TURNS }), sandbox);
      expect(outcome.commandStdout).toBe(EXPECTED_OUTPUT);
      expect(outcome.finalText).toContain(EXPECTED_OUTPUT);
    } finally {
      await sandbox.dispose?.();
    }
    expect(e2b.sandboxes.size).toBe(0);
  });

  it("refuses a path outside the workspace and reports it to the model as a failed tool call", async () => {
    const sandbox = await createDaytonaSandbox({ apiKey: daytona.apiKey, apiUrl: daytona.url });
    try {
      await expect(sandbox.writeFile("../escape.txt", "x")).rejects.toMatchObject({ code: "path_escape" });
      const r = await sandbox.run({ command: "sh", args: ["-c", "exit 4"] });
      expect(r).toMatchObject({ exitCode: 4, timedOut: false });
      const slow = await sandbox.run({ command: "sleep", args: ["20"], timeoutMs: 1_000 });
      expect(slow).toMatchObject({ timedOut: true, exitCode: 1 });
    } finally {
      await sandbox.dispose?.();
    }
  });
});

describe("a hosted exec's output cap", () => {
  it("is reported through the Sandbox: the bytes the command wrote, only when it kept fewer", async () => {
    const sandbox = await createE2BSandbox({ apiKey: e2b.apiKey, apiUrl: e2b.url, envdUrl: (id) => `${e2b.url}/envd/${id}`, maxOutputBytes: 100 });
    try {
      const cut = await sandbox.run({ command: "sh", args: ["-c", "head -c 5000 /dev/zero | tr '\\0' a"] });
      expect(cut.stdout).toHaveLength(100);
      expect(cut.stdoutTotalBytes).toBe(5_000);
      expect(cut.stderrTotalBytes).toBeUndefined();
      const whole = await sandbox.run({ command: "sh", args: ["-c", "echo hi"] });
      expect(whole.stdoutTotalBytes).toBeUndefined();

      // The shell tool says so instead of passing the kept start off as the whole output.
      const registry = new ToolRegistry();
      for (const tool of createCoreAgentToolkit({ allowNetwork: false })) registry.register(tool);
      const agent: AgentSpec = { id: "cap", name: "Cap", instructions: "x", model: "test" };
      const context = { runId: "r", traceId: "t", sessionId: "s", agent, sandbox, remember: async () => ({}), learn: async () => undefined };
      const result = await registry.execute("shell", { command: "head -c 5000 /dev/zero | tr '\\0' a" }, context as unknown as ToolExecutionContext);
      expect(result.error).toBeUndefined();
      expect((result.content as JsonObject).stdout).toBe(
        `${"a".repeat(100)}\n[The sandbox kept only the first 100 of the 5000 bytes the command wrote; the rest was never captured.]`
      );
    } finally {
      await sandbox.dispose?.();
    }
  });
});
