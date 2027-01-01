import { afterEach, describe, expect, it } from "vitest";
import {
  classifyVerdict,
  createExecutionVerifier,
  extractRunnableBlock,
  NOTHING_RUNNABLE_REASON,
  OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV,
  resolveSocietyVerifyUnconfined,
  SocietyVerifyUnconfinedValueError,
  societyVerifyUnconfinedNotice,
  type VerifierNodeSandbox,
  type VerifierSandbox,
} from "./index.js";

const nodeInput = (artifact: string) => ({
  goal: "verify",
  artifact,
  nodeId: "n1",
  depthRemaining: 0,
});

const POLLUTED_KEYS = [
  OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV,
  "mode",
  "ok",
  "verified",
  "reason",
  "timedOut",
  "refusal",
] as const;

afterEach(() => {
  for (const key of POLLUTED_KEYS) {
    if (Object.hasOwn(Object.prototype, key)) {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
  }
});

describe("headless execution verifier", () => {
  it("extracts and normalizes fenced runnable blocks and classifies verdicts", () => {
    expect(extractRunnableBlock("prose only")).toBeUndefined();
    expect(extractRunnableBlock("```json\n{}\n```")).toBeUndefined();
    expect(extractRunnableBlock("```sh\r\necho 1\r\n```")).toEqual({
      lang: "bash",
      code: "echo 1",
    });
    expect(extractRunnableBlock("```py\nprint(1)\n```")).toEqual({
      lang: "python",
      code: "print(1)",
    });
    expect(extractRunnableBlock("```mjs\nconsole.log(1)\n```")).toEqual({
      lang: "node",
      code: "console.log(1)",
    });

    expect(classifyVerdict({ ok: true, reason: "execution passed (node, exit 0)" })).toBe("passed");
    expect(classifyVerdict({ ok: false, reason: "execution FAILED (node, exit 1)" })).toBe(
      "failed",
    );
    expect(classifyVerdict({ ok: true, verified: false, reason: NOTHING_RUNNABLE_REASON })).toBe(
      "unverifiable",
    );
    expect(classifyVerdict({ ok: false, verified: false, reason: "blocked — unverified" })).toBe(
      "unverifiable",
    );
  });

  it("validates OMEGA_SOCIETY_VERIFY_UNCONFINED strictly and resists Object.prototype pollution", () => {
    expect(resolveSocietyVerifyUnconfined({})).toBe(false);
    expect(resolveSocietyVerifyUnconfined({ [OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV]: "0" })).toBe(
      false,
    );
    expect(resolveSocietyVerifyUnconfined({ [OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV]: " 1 " })).toBe(
      true,
    );
    expect(() =>
      resolveSocietyVerifyUnconfined({ [OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV]: "true" }),
    ).toThrow(SocietyVerifyUnconfinedValueError);

    expect(societyVerifyUnconfinedNotice({})).toBeUndefined();
    expect(societyVerifyUnconfinedNotice({ [OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV]: "1" })).toContain(
      `${OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV}=1`,
    );
    expect(
      societyVerifyUnconfinedNotice({ [OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV]: "yes" }),
    ).toContain("fails until you change it");

    Object.defineProperty(Object.prototype, OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV, {
      configurable: true,
      value: "1",
    });
    expect(resolveSocietyVerifyUnconfined({})).toBe(false);
    expect(societyVerifyUnconfinedNotice({})).toBeUndefined();
  });

  it("enforces fail-closed confinement defaults for bash, python, and node", async () => {
    const calls: string[] = [];
    const localSandbox: VerifierSandbox = {
      mode: "local",
      async run(cmd) {
        calls.push(cmd.command);
        return { exitCode: 0 };
      },
      async inspectCommand() {
        return { unresolved: [] };
      },
    };

    const confinedNodeRunner = (): VerifierNodeSandbox => ({
      async confinement() {
        return { reads: "sandbox-dir", network: "off" };
      },
      async run() {
        return { exitCode: 0, stdout: "42\n", stderr: "", timedOut: false };
      },
    });

    const verify = createExecutionVerifier(localSandbox, {
      env: {},
      nodeSandbox: confinedNodeRunner,
      platform: "darwin",
      hasExecutable: () => true,
    });

    // Prose is never penalized
    expect(await verify(nodeInput("plain prose"))).toEqual({
      ok: true,
      verified: false,
      reason: NOTHING_RUNNABLE_REASON,
    });

    // Bash & python do not run without opt-in outside docker/remote
    expect(await verify(nodeInput("```bash\necho hi\n```"))).toMatchObject({
      ok: true,
      verified: false,
    });
    expect(await verify(nodeInput("```python\nprint(1)\n```"))).toMatchObject({
      ok: true,
      verified: false,
    });
    expect(calls).toEqual([]);

    // Confined node passes
    expect(await verify(nodeInput("```node\nconsole.log(42)\n```"))).toEqual({
      ok: true,
      reason: "execution passed (node, exit 0, confined: reads only its folder, no network)",
    });

    // Repair segments verify the LAST runnable block
    expect(
      await verify(nodeInput("```bash\nexit 1\n```\n---\n```node\nconsole.log(42)\n```")),
    ).toMatchObject({ ok: true });
  });

  it("runs vetted blocks in isolated docker/remote sandboxes and redacts secrets in diagnostics", async () => {
    const secret = `sk-ant-api03-${"kP4".repeat(20)}`;
    const dockerSandbox: VerifierSandbox = {
      mode: "docker",
      async inspectCommand() {
        return { unresolved: [] };
      },
      async run() {
        return { exitCode: 1, stderr: `boom with key ${secret}\n` };
      },
    };

    const verify = createExecutionVerifier(dockerSandbox, { env: {} });
    const verdict = await verify(nodeInput("```python\nraise SystemExit(1)\n```"));
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain("execution FAILED (python, exit 1, in the docker sandbox)");
    expect(verdict.reason).toContain("[redacted]");
    expect(verdict.reason).not.toContain("kP4kP4");

    // Prototype pollution on mode/ok/verified cannot elevate an unisolated sandbox to docker
    Object.defineProperty(Object.prototype, "mode", { configurable: true, value: "docker" });
    Object.defineProperty(Object.prototype, "ok", { configurable: true, value: true });
    let ran = 0;
    const bareSandbox: VerifierSandbox = {
      async run() {
        ran += 1;
        return { exitCode: 0 };
      },
      async inspectCommand() {
        return { unresolved: [] };
      },
    };
    const bareVerify = createExecutionVerifier(bareSandbox, { env: {} });
    const bareVerdict = await bareVerify(nodeInput("```bash\necho hi\n```"));
    expect(bareVerdict).toMatchObject({ ok: true, verified: false });
    expect(ran).toBe(0);
    expect(classifyVerdict({} as { ok: boolean })).toBe("failed");
  });
});
