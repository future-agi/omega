import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";

/**
 * The `docker create` arguments carry the VALUES of secretEnv / inheritEnv variables. The docker CLI runs with a
 * scrubbed environment, so a bare `--env KEY` would be looked up in nothing and the variable would never arrive.
 */
async function createArgsFor(policy: Record<string, unknown>): Promise<string[]> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-docker-env-"));
  const original = LocalSandbox.prototype.run;
  let captured: string[] | undefined;
  const unexpectedCalls: string[][] = [];
  LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
    const args = command.args ?? [];
    // The daemon's user mode is asked before every container start; an empty security list answers it.
    if (args[0] === "info") return { exitCode: 0, stdout: "[]", stderr: "", timedOut: false };
    if (captured === undefined && args[0] === "create") {
      captured = [...args];
      return { exitCode: 1, stdout: "", stderr: "stop", timedOut: false };
    }
    // A failed create is reconciled by inspecting the reserved name and confirming its absence.
    if (captured !== undefined && args[0] === "container" && args[1] === "inspect") {
      return { exitCode: 1, stdout: "", stderr: "No such container", timedOut: false };
    }
    if (captured !== undefined && args[0] === "container" && args[1] === "ls") {
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    }
    unexpectedCalls.push([...args]);
    throw new Error("Unexpected Docker call in the create-arguments fixture");
  };
  try {
    // A trusted executable satisfies construction; the stub above prevents every real CLI invocation.
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root, network: "none", ...policy, dockerExecutable: process.execPath } as never);
    await sandbox.run({ command: "sh", args: ["-c", "true"] }).catch(() => undefined);
  } finally {
    LocalSandbox.prototype.run = original;
    await rm(root, { recursive: true, force: true });
  }
  expect(unexpectedCalls).toEqual([]);
  expect(captured).toBeDefined();
  return captured!;
}
function envPairs(args: string[]): string[] {
  return args.flatMap((a, i) => (a === "--env" ? [args[i + 1] ?? ""] : []));
}

describe("DockerSandbox host variables reach the container", () => {
  it("secretEnv names are passed with their values, and unset ones are skipped", async () => {
    process.env["OMEGA_DENV_SECRET"] = "s3cret-value";
    delete process.env["OMEGA_DENV_UNSET"];
    try {
      const pairs = envPairs(await createArgsFor({ inheritEnv: false, secretEnv: ["OMEGA_DENV_SECRET", "OMEGA_DENV_UNSET"] }));
      expect(pairs).toContain("OMEGA_DENV_SECRET=s3cret-value");
      expect(pairs.some((p) => p.startsWith("OMEGA_DENV_UNSET"))).toBe(false);
    } finally { delete process.env["OMEGA_DENV_SECRET"]; }
  });
  it("inheritEnv:true passes host variables with values; an explicit env value wins; inheritEnv:false passes none", async () => {
    process.env["OMEGA_DENV_HOST"] = "host-value";
    process.env["OMEGA_DENV_BOTH"] = "from-host";
    try {
      const on = envPairs(await createArgsFor({ inheritEnv: true, env: { OMEGA_DENV_BOTH: "explicit" } }));
      expect(on).toContain("OMEGA_DENV_HOST=host-value");
      expect(on).toContain("OMEGA_DENV_BOTH=explicit");
      expect(on).not.toContain("OMEGA_DENV_BOTH=from-host");
      const off = envPairs(await createArgsFor({ inheritEnv: false }));
      expect(off.some((p) => p.startsWith("OMEGA_DENV_HOST"))).toBe(false);
    } finally { delete process.env["OMEGA_DENV_HOST"]; delete process.env["OMEGA_DENV_BOTH"]; }
  });
});
