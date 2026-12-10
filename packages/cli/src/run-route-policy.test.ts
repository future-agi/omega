/**
 * `omega run` applies the promoted model-route policy that `omega model route-policy promote` records,
 * says so on stderr, and skips it under `--no-route-policy`.
 *
 * The run needs two registered providers for a policy to choose between: echo, and a `--backend`
 * provider. The backend resolution is mocked to a fixed offline provider, so nothing leaves the
 * process and no credential is read.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider } from "@omega/core";
import { DEFAULT_RUN_ROUTE_POLICY_STORE, resolveRunRoutePolicyStore } from "./run-route-policy.js";

const fakeBackend: ModelProvider = {
  id: "fake-backend",
  supports: ["text"],
  async generate() {
    return { content: "from fake-backend" };
  }
};

vi.mock("./chat/backend-resolution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chat/backend-resolution.js")>()),
  resolveChatBackend: async () => ({ ok: true, provider: fakeBackend })
}));

/** A promoted record in the store's file format: router `fake-backend` goes to `echo` first. */
function promotedPolicyFile(): string {
  const now = "2026-09-01T00:00:00.000Z";
  return `${JSON.stringify({
    version: 1,
    policies: [{
      id: "route-policy-1",
      policyId: "prefer-echo",
      version: 1,
      status: "promoted",
      fingerprint: "fp-1",
      routerId: "fake-backend",
      policy: {},
      routePriorities: [{ providerId: "echo", priority: 10 }, { providerId: "fake-backend", priority: 1 }],
      providerStats: [],
      evalGate: {},
      tags: ["model-route-policy"],
      createdAt: now,
      updatedAt: now
    }]
  }, null, 2)}\n`;
}

describe("omega run applies promoted route policies", { timeout: 30_000 }, () => {
  let tmp: string;
  let spec: string;
  let previousExitCode: typeof process.exitCode;
  const previousCwd = process.cwd();

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-run-route-policy-"));
    spec = path.join(tmp, "omega.agent.json");
    await writeFile(spec, `${JSON.stringify({ id: "router", name: "Router", instructions: "Answer.", model: "echo" })}\n`, "utf8");
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    process.exitCode = previousExitCode;
    await rm(tmp, { recursive: true, force: true });
  });

  it("runs the provider a promoted policy names, and discloses it on stderr", async () => {
    const store = path.join(tmp, "policies.json");
    await writeFile(store, promotedPolicyFile(), "utf8");
    const { stdout, stderr } = await runCli(["run", "--spec", spec, "--input", "hi", "--backend", "fake", "--model-route-policy-store", store]);
    expect(stdout).toBe("Echo: hi\n");
    expect(stderr).toContain("Route policy prefer-echo v1");
    expect(stderr).toContain("fake-backend -> echo");
    expect(stderr).toContain("--no-route-policy");
  });

  it("reads the default store in the working directory when it exists", async () => {
    await mkdir(path.join(tmp, ".omega"), { recursive: true });
    await writeFile(path.join(tmp, DEFAULT_RUN_ROUTE_POLICY_STORE), promotedPolicyFile(), "utf8");
    process.chdir(tmp);
    const { stdout } = await runCli(["run", "--spec", spec, "--input", "hi", "--backend", "fake"]);
    expect(stdout).toBe("Echo: hi\n");
  });

  it("--no-route-policy runs the agent's own model and says nothing", async () => {
    await mkdir(path.join(tmp, ".omega"), { recursive: true });
    await writeFile(path.join(tmp, DEFAULT_RUN_ROUTE_POLICY_STORE), promotedPolicyFile(), "utf8");
    process.chdir(tmp);
    const { stdout, stderr } = await runCli(["run", "--spec", spec, "--input", "hi", "--backend", "fake", "--no-route-policy"]);
    expect(stdout).toBe("from fake-backend\n");
    expect(stderr).not.toContain("Route policy");
  });

  it("refuses a --model-route-policy-store path that does not exist", async () => {
    const missing = path.join(tmp, "missing.json");
    const { stdout, stderr } = await runCli(["run", "--spec", spec, "--input", "hi", "--model-route-policy-store", missing]);
    expect(stdout).toBe("");
    expect(stderr).toContain(`Route policy store not found: ${missing}`);
    expect(process.exitCode).toBe(1);
  });
});

describe("resolveRunRoutePolicyStore", () => {
  it("uses no store when the default file is absent, or when disabled", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-run-route-policy-unit-"));
    try {
      expect(resolveRunRoutePolicyStore({ disabled: false, cwd: dir })).toBeUndefined();
      await mkdir(path.join(dir, ".omega"), { recursive: true });
      await writeFile(path.join(dir, DEFAULT_RUN_ROUTE_POLICY_STORE), promotedPolicyFile(), "utf8");
      expect(resolveRunRoutePolicyStore({ disabled: false, cwd: dir })?.path).toBe(DEFAULT_RUN_ROUTE_POLICY_STORE);
      expect(resolveRunRoutePolicyStore({ disabled: true, cwd: dir })).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

async function runCli(argv: string[]): Promise<{ stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += chunk.toString();
    return true;
  });
  try {
    const { main } = await import("./index.js");
    await main(argv);
    return { stdout, stderr };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}
