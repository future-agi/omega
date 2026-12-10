import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DockerSandbox,
  createSandbox,
  registerRemoteSandboxProvider,
  resetRemoteSandboxProvidersForTests,
  type Sandbox
} from "./index.js";

// Known issue 68: a team's check in a Docker or remote sandbox failed closed because neither sandbox could say,
// without running, what it would do. No Docker daemon is needed: "docker" is node itself, never asked to run a container.
describe("DockerSandbox.inspectCommand", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function docker(extra: Record<string, unknown> = {}): Promise<DockerSandbox> {
    const root = await mkdtemp(path.join(tmpdir(), "omega-docker-inspect-"));
    roots.push(root);
    return new DockerSandbox({ mode: "docker", image: "unused:test", root, dockerExecutable: process.execPath, ...extra } as never);
  }

  it("is a method, and reports a command it would start with nothing unresolved", async () => {
    const box = await docker({ commandDenylist: ["curl"] });
    expect(typeof box.inspectCommand).toBe("function");
    expect(await box.inspectCommand({ command: "python3", args: ["-c", "print(1)"] })).toEqual({ unresolved: [] });
  });

  it("returns the refusal run would throw for a denied program in a shell line", async () => {
    const box = await docker({ commandDenylist: ["rm", "curl"] });
    const line = { command: "sh", args: ["-c", "echo ok && curl https://example.com"] };
    const refusal = (await box.inspectCommand(line)).refusal;
    expect(refusal).toBe("Sandbox command is denied by policy: curl");
    await expect(box.run(line)).rejects.toThrow(refusal!);
  });

  it("refuses a program outside commandAllowlist", async () => {
    const box = await docker({ commandAllowlist: ["python3"] });
    expect((await box.inspectCommand({ command: "bash", args: ["-c", "true"] })).refusal)
      .toBe("Sandbox command is not in commandAllowlist: bash");
  });

  it("lists what the guard could not resolve", async () => {
    const box = await docker({ commandDenylist: ["rm"] });
    const inspection = await box.inspectCommand({ command: "sh", args: ["-c", "eval \"$X\""] });
    expect(inspection.refusal).toBeUndefined();
    expect(inspection.unresolved.length).toBeGreaterThan(0);
  });
});

describe("RemoteSandbox.inspectCommand", () => {
  afterEach(() => resetRemoteSandboxProvidersForTests());

  function remote(extra: Record<string, unknown> = {}): { sandbox: Sandbox; created: () => number } {
    let created = 0;
    registerRemoteSandboxProvider("inspect-test", () => {
      created += 1;
      return { mode: "remote", async run() { return { exitCode: 0, stdout: "", stderr: "" }; }, async readFile() { return ""; }, async writeFile() {}, async listFiles() { return []; } } as unknown as Sandbox;
    });
    return { sandbox: createSandbox({ mode: "remote", provider: "inspect-test", ...extra } as never), created: () => created };
  }

  it("is a method that reports a command it would send, and creates no machine", async () => {
    const { sandbox, created } = remote({ commandDenylist: ["rm"] });
    expect(typeof sandbox.inspectCommand).toBe("function");
    expect(await sandbox.inspectCommand!({ command: "python3", args: ["-c", "print(1)"] })).toEqual({ unresolved: [] });
    expect(created()).toBe(0);
  });

  it("returns the refusal run would throw for the program name", async () => {
    const { sandbox, created } = remote({ commandDenylist: ["rm"], commandAllowlist: undefined });
    expect((await sandbox.inspectCommand!({ command: "rm", args: ["x"] })).refusal).toBe("Sandbox command is denied by policy: rm");
    expect(created()).toBe(0);
  });
});
