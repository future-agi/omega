import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createHarnessOs } from "./harness-os-runtime.js";
import { createLocalSandboxProvider, type SandboxProvider } from "./harness-os-sandbox.js";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-credential-injection-"));
  dirs.push(dir);
  return dir;
}

/** A container-kind provider (createHarnessOs requires kind "container") delegating to the local provider; no OCI claim. */
function containerProvider(baseDir: string): SandboxProvider {
  const delegate = createLocalSandboxProvider({ baseDir });
  return {
    kind: "container",
    createWorkspace: (spec) => delegate.createWorkspace(spec),
    exec: (workspace, input, onOutput) => delegate.exec(workspace, input, onOutput),
    collectArtifacts: (workspace, patterns, artifacts, options) => delegate.collectArtifacts(workspace, patterns, artifacts, options),
    destroyWorkspace: (workspace) => delegate.destroyWorkspace(workspace)
  };
}

describe("createHarnessOs forwards the managed credential injection policy", () => {
  it("passes credentialInjection to the local and the container managed-sandbox lifecycles", () => {
    const dir = scratchDir();
    const os = createHarnessOs({
      rootDir: dir,
      managedSandbox: { sqliteStatePath: path.join(dir, "local-managed.sqlite"), credentialInjection: "refuse" },
      containerSandbox: { bindingId: "container-primary", provider: containerProvider(path.join(dir, "container-workspaces")) }
    });
    try {
      expect(os.managedSandbox!.managedSandboxCredentialInjectionMode()).toBe("refuse");
      expect(os.sandboxBindings.container!.managedSandbox.managedSandboxCredentialInjectionMode()).toBe("refuse");
    } finally {
      os.close();
    }
  });

  it("keeps the allow default when the option is absent", () => {
    const dir = scratchDir();
    const os = createHarnessOs({
      rootDir: dir,
      managedSandbox: { sqliteStatePath: path.join(dir, "local-managed.sqlite") },
      containerSandbox: { bindingId: "container-primary", provider: containerProvider(path.join(dir, "container-workspaces")) }
    });
    try {
      expect(os.managedSandbox!.managedSandboxCredentialInjectionMode()).toBe("allow");
      expect(os.sandboxBindings.container!.managedSandbox.managedSandboxCredentialInjectionMode()).toBe("allow");
    } finally {
      os.close();
    }
  });
});
