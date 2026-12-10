// Known issue 68: with core's own Docker and remote sandboxes, the team's execution check runs the answer instead of
// failing closed, because both sandboxes now answer inspectCommand.
import { afterEach, describe, expect, it } from "vitest";
import { createSandbox, registerRemoteSandboxProvider, resetRemoteSandboxProvidersForTests, type Sandbox } from "@omega/core";
import { createExecutionVerifier } from "./execution-verifier.js";

const node = (artifact: string) => ({ goal: "g", artifact, nodeId: "n1", depthRemaining: 0 });

describe("the execution check in a core remote sandbox", () => {
  afterEach(() => resetRemoteSandboxProvidersForTests());

  function remote(exitCode: number, policy: Record<string, unknown> = {}): { sandbox: Sandbox; ran: unknown[] } {
    const ran: unknown[] = [];
    registerRemoteSandboxProvider("verify-test", () => ({
      mode: "remote",
      async run(command: unknown) { ran.push(command); return { exitCode, stdout: "", stderr: "" }; },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; }
    }) as unknown as Sandbox);
    return { sandbox: createSandbox({ mode: "remote", provider: "verify-test", ...policy } as never), ran };
  }

  it("runs a python answer and passes it, instead of failing closed", async () => {
    const { sandbox, ran } = remote(0);
    const verdict = await createExecutionVerifier(sandbox as never)(node("```python\nprint(6 * 7)\n```"));
    expect(verdict).toEqual({ ok: true, reason: "execution passed (python, exit 0, in the remote sandbox)" });
    expect(ran).toHaveLength(1);
  });

  it("runs a bash answer and fails a wrong one on its exit code", async () => {
    const { sandbox } = remote(2);
    const verdict = await createExecutionVerifier(sandbox as never)(node("```bash\nexit 2\n```"));
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain("execution FAILED (bash, exit 2)");
  });

  it("still does not run a block the sandbox's policy refuses", async () => {
    const { sandbox, ran } = remote(0, { commandDenylist: ["python3"] });
    const verdict = await createExecutionVerifier(sandbox as never)(node("```python\nprint(1)\n```"));
    expect(verdict).toEqual({ ok: false, verified: false, reason: "blocked by sandbox policy — unverified (not run): Sandbox command is denied by policy: python3" });
    expect(ran).toEqual([]);
  });
});
