import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { LocalSandbox } from "./sandbox.js";
import type { ToolExecutionContext } from "./types.js";

describe.skipIf(process.platform !== "win32")("Windows local shell smoke", () => {
  let root: string;
  let sandbox: LocalSandbox;
  let shell: ReturnType<typeof createBaselineBashTools>[number];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "omega-windows-shell-"));
    sandbox = new LocalSandbox({ mode: "local", root });
    shell = createBaselineBashTools().find((tool) => tool.name === "shell")!;
  });

  afterEach(async () => {
    await sandbox.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  it("runs a command through ComSpec and returns output", async () => {
    const result = (await shell.execute({ command: "echo omega-windows-shell" }, {
      sandbox,
    } as unknown as ToolExecutionContext)) as {
      exitCode: number;
      stdout: string;
      evidence: { commandLine: string[] };
    };
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("omega-windows-shell");
    expect(result.evidence.commandLine.slice(1, 4)).toEqual(["/d", "/s", "/c"]);
  });

  it("marks a timed-out command after taskkill owns its descendants", async () => {
    const result = (await shell.execute(
      { command: "timeout /t 30 /nobreak > nul", timeoutMs: 10 },
      { sandbox } as unknown as ToolExecutionContext,
    )) as { timedOut: boolean; exitCode: number };
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
  });

  it("marks an Esc-style abort as cancelled", async () => {
    const controller = new AbortController();
    const abort = setTimeout(() => controller.abort(), 50);
    try {
      const result = (await shell.execute({ command: "timeout /t 30 /nobreak > nul" }, {
        sandbox,
        signal: controller.signal,
      } as ToolExecutionContext)) as { cancelled?: boolean; exitCode: number };
      expect(result.cancelled).toBe(true);
      expect(result.exitCode).toBe(130);
    } finally {
      clearTimeout(abort);
    }
  });
});
