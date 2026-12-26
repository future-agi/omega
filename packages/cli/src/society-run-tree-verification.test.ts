import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { societyCommand } from "./society-command.js";
import { createDockerVerifierSandbox, societyTreeSandboxKind, type SocietyModelResolver, type SocietyRunReport } from "./society-run-command.js";

function capture() {
  let out = "";
  let err = "";
  return {
    stdout: { write: (chunk: string) => { out += chunk; return true; } },
    stderr: { write: (chunk: string) => { err += chunk; return true; } },
    out: () => out,
    err: () => err
  };
}

function fixedBlockProvider(block: string): ModelProvider {
  return {
    id: "fixture:tree-verifier",
    supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      return {
        content: block,
        usage: { inputTokens: 10, outputTokens: 12, totalTokens: 22 }
      };
    }
  };
}

function resolverFor(provider: ModelProvider): SocietyModelResolver {
  return async () => ({ ok: true, provider, model: provider.id });
}

describe("omega society run --route tree verification reporting", () => {
  it("documents confinement and unverified behavior honestly in --help", async () => {
    const io = capture();
    const code = await societyCommand(["run", "--help"], { stdout: io.stdout, stderr: io.stderr });
    expect(code).toBe(0);
    expect(io.out()).toContain("OMEGA_SOCIETY_VERIFY_UNCONFINED=1");
    expect(io.out()).toContain("unverified");
    expect(io.out()).toContain("python locally only on macOS and Linux 5.13+");
    expect(io.out()).not.toContain("macOS seatbelt");
    expect(io.out()).not.toContain("Docker/remote sandbox");
  });

  it("explicitly reports 'code not run' and marks unverified in text and JSON when python verification is skipped", async () => {
    const failingPython = '```python\nassert 1 == 2, "deliberate failure"\n```';
    const resolveModel = resolverFor(fixedBlockProvider(failingPython));

    const textIo = capture();
    const textCode = await societyCommand(
      ["run", "--route", "tree", "--goal", "Reply with the python block", "--model", "fixture:tree-verifier", "--max-agents", "1"],
      { stdout: textIo.stdout, stderr: textIo.stderr, env: {}, resolveModel }
    );
    expect(textCode).toBe(0);
    expect(textIo.out()).toContain("code not run:");
    expect(textIo.out()).toContain("OMEGA_SOCIETY_VERIFY_UNCONFINED=1");
    expect(textIo.out()).toContain("unverified");
    expect(textIo.out()).not.toContain("the run delivered its result");

    const jsonIo = capture();
    const jsonCode = await societyCommand(
      ["run", "--route", "tree", "--goal", "Reply with the python block", "--model", "fixture:tree-verifier", "--max-agents", "1", "--json"],
      { stdout: jsonIo.stdout, stderr: jsonIo.stderr, env: {}, resolveModel }
    );
    expect(jsonCode).toBe(0);
    const report = JSON.parse(jsonIo.out()) as SocietyRunReport;
    expect(report.verified).toBe(false);
    expect(report.unverified).toBe(true);
    expect(report.verification?.status).toBe("unverified");
    expect(report.verification?.executed).toBe(false);
    expect(report.verification?.language).toBe("python");
    expect(report.verification?.reason).toMatch(/not run|cannot confine python|OMEGA_SOCIETY_VERIFY_UNCONFINED=1/i);
    expect(report.verification?.hint).toContain("--sandbox docker");
    expect(report.verification?.hint).toContain("OMEGA_SOCIETY_VERIFY_UNCONFINED=1");
    expect(report.verification?.hint).toContain("macOS and Linux 5.13+ only");
  }, 30_000);

  it("fails non-zero and reports execution failure when a runnable block actually executes and fails", async () => {
    const failingBash = "```bash\nexit 3\n```";
    const resolveModel = resolverFor(fixedBlockProvider(failingBash));
    const env = { ...process.env, OMEGA_SOCIETY_VERIFY_UNCONFINED: "1" };

    const jsonIo = capture();
    const code = await societyCommand(
      ["run", "--route", "tree", "--goal", "Reply with failing bash block", "--model", "fixture:tree-verifier", "--max-agents", "1", "--json"],
      { stdout: jsonIo.stdout, stderr: jsonIo.stderr, env, resolveModel }
    );
    expect(code).toBe(1);
    const report = JSON.parse(jsonIo.out()) as SocietyRunReport;
    expect(report.deliverable).toBe(false);
    expect(report.verified).toBe(false);
    expect(report.unverified).toBe(true);
    expect(report.verification?.status).toBe("failed");
    expect(report.verification?.executed).toBe(true);
    expect(report.terminatedBy).toContain("execution FAILED");
  }, 30_000);

  it("lists --sandbox and --docker-image in --help and names --sandbox docker in the skipped-code hint", async () => {
    const helpIo = capture();
    expect(await societyCommand(["run", "--help"], { stdout: helpIo.stdout, stderr: helpIo.stderr })).toBe(0);
    expect(helpIo.out()).toContain("--sandbox <mode>");
    expect(helpIo.out()).toContain("--docker-image <image>");

    const resolveModel = resolverFor(fixedBlockProvider('```python\nprint("hi")\n```'));
    const jsonIo = capture();
    const code = await societyCommand(
      ["run", "--route", "tree", "--goal", "Reply with the python block", "--model", "fixture:tree-verifier", "--max-agents", "1", "--json", "--sandbox", "local"],
      { stdout: jsonIo.stdout, stderr: jsonIo.stderr, env: {}, resolveModel }
    );
    expect(code).toBe(0);
    const report = JSON.parse(jsonIo.out()) as SocietyRunReport;
    expect(report.verification?.executed).toBe(false);
    expect(report.verification?.hint).toContain("--sandbox docker");
    expect(report.verification?.hint).toContain("macOS and Linux 5.13+ only");
  }, 30_000);

  it("default two-image docker verifier wrapper exposes inspectCommand and delegates to the target container", async () => {
    const sandbox = createDockerVerifierSandbox(process.cwd(), "python:3.12-slim");
    expect(sandbox.mode).toBe("docker");
    expect(typeof sandbox.inspectCommand).toBe("function");
    const pyCheck = await sandbox.inspectCommand!({ command: "python3", args: ["-c", "assert 1 == 2"] });
    expect(pyCheck.refusal).toBeUndefined();
    const shCheck = await sandbox.inspectCommand!({ command: "sh", args: ["-c", "exit 3"] });
    expect(shCheck.refusal).toBeUndefined();
    const nodeCheck = await sandbox.inspectCommand!({ command: "node", args: ["-e", "process.exit(1)"] });
    expect(nodeCheck.refusal).toBeUndefined();
  });

  it("in auto a running Docker is used, unless the person asked for this machine; --sandbox wins over both", () => {
    const up = () => true;
    const down = () => false;
    const optIn = { OMEGA_SOCIETY_VERIFY_UNCONFINED: "1" };
    expect(societyTreeSandboxKind("auto", {}, up)).toBe("docker");
    // OMEGA_SOCIETY_VERIFY_UNCONFINED=1 is the person's own choice: a check that needs git or the network passes here.
    expect(societyTreeSandboxKind("auto", optIn, up)).toBe("local");
    expect(societyTreeSandboxKind("auto", { OMEGA_SOCIETY_VERIFY_UNCONFINED: "0" }, up)).toBe("docker");
    expect(societyTreeSandboxKind("docker", optIn, up)).toBe("docker");
    expect(societyTreeSandboxKind("auto", optIn, down)).toBe("local");
    expect(societyTreeSandboxKind("local", optIn, up)).toBe("local");
    expect(societyTreeSandboxKind("auto", { ...optIn, OMEGA_SOCIETY_SANDBOX: "local" }, up)).toBe("local");
    expect(societyTreeSandboxKind("docker", {}, down)).toBe("docker");
  });

  it("says on stderr that the opt-in runs an answer's code on this machine, only where it decides", async () => {
    const says = "OMEGA_SOCIETY_VERIFY_UNCONFINED=1: an answer's code is checked on this machine";
    const run = async (value: string, ...args: string[]) => {
      const io = capture();
      const code = await societyCommand(
        ["run", "--route", "tree", "--goal", "Reply with a bash block", "--model", "fixture:tree-verifier", "--max-agents", "1", ...args],
        { stdout: io.stdout, stderr: io.stderr, env: { ...process.env, OMEGA_SOCIETY_VERIFY_UNCONFINED: value }, resolveModel: resolverFor(fixedBlockProvider("```bash\necho checked\n```")) }
      );
      return { code, err: io.err() };
    };
    const asked = await run("1");
    expect(asked.code).toBe(0);
    expect(asked.err.split(says)).toHaveLength(2);
    expect((await run("1", "--json")).err).not.toContain(says);
    expect((await run("1", "--sandbox", "local")).err).not.toContain(says);
    expect((await run("0")).err).not.toContain(says);
  }, 30_000);

  it("refuses an unknown --sandbox mode with exit 2 before any model call", async () => {
    let calls = 0;
    const counting: ModelProvider = { ...fixedBlockProvider("x"), async generate() { calls += 1; return { content: "x", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }; } };
    const io = capture();
    const code = await societyCommand(
      ["run", "--route", "tree", "--goal", "g", "--model", "fixture:tree-verifier", "--sandbox", "vm"],
      { stdout: io.stdout, stderr: io.stderr, env: {}, resolveModel: resolverFor(counting) }
    );
    expect(code).toBe(2);
    expect(io.err()).toContain("--sandbox must be auto, local or docker");
    expect(calls).toBe(0);
  });
});
