/** A managed sandbox on a hosted provider keeps the permissions of its files when it sleeps. No network: scripts run here. */
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createArtifactFs, createManagedSandbox } from "@omega/core";
import type { HostedBackend } from "./backend.js";
import { createHostedSandboxProvider } from "./provider.js";

let base: string;
let scripts: string[];
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-hosted-permissions-")));
  scripts = [];
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function shellBackend(): HostedBackend {
  return {
    service: "permissions",
    networkBlocked: false,
    create: async () => "sbx-permissions",
    async run(_id, request) {
      scripts.push(request.script);
      const done = spawnSync("sh", ["-c", request.script], {
        env: { PATH: "/usr/bin:/bin", HOME: base },
        encoding: "utf8",
        timeout: 20_000,
      });
      return { exitCode: done.status ?? 137, output: `${done.stdout ?? ""}${done.stderr ?? ""}` };
    },
    writeFile: (_id, file, bytes) => writeFile(file, bytes),
    readFile: async (_id, file) => new Uint8Array(await readFile(file)),
    async remove() {},
  };
}

describe.skipIf(process.platform !== "linux")("a hosted provider", () => {
  it("keeps the ordinary permissions of files over a sleep", async () => {
    const provider = createHostedSandboxProvider({ backend: shellBackend() });
    const managed = createManagedSandbox({
      provider,
      artifacts: createArtifactFs({ root: path.join(base, "artifacts") }),
      rootDir: path.join(base, "managed"),
    });
    const spec = {
      files: { "bin/run.sh": "#!/bin/sh\n", "a 'key'": "k", plain: "p" },
      fileModes: { "bin/run.sh": 0o755, "a 'key'": 0o600 },
    };
    const { workspace } = await managed.allocate({ id: "hosted", spec });
    const mode = (rootDir: string, name: string): number =>
      lstatSync(path.join(rootDir, name)).mode & 0o7777;
    expect([mode(workspace!.rootDir, "bin/run.sh"), mode(workspace!.rootDir, "a 'key'")]).toEqual([
      0o755, 0o600,
    ]);
    chmodSync(path.join(workspace!.rootDir, "plain"), 0o4751);
    await managed.hibernate("hosted");
    const root = (await managed.resume("hosted")).workspace!.rootDir;
    expect(["bin/run.sh", "a 'key'", "plain"].map((name) => mode(root, name))).toEqual([
      0o755, 0o600, 0o751,
    ]);
    await managed.destroy("hosted");
  });

  it("asks for no permissions when it only collects files", async () => {
    const provider = createHostedSandboxProvider({ backend: shellBackend() });
    const workspace = await provider.createWorkspace({ files: { a: "a" } });
    const [ref] = await provider.collectArtifacts(
      workspace,
      ["*"],
      createArtifactFs({ root: path.join(base, "artifacts") }),
    );
    expect(ref!.metadata).not.toHaveProperty("mode");
    expect(scripts.some((script) => script.includes("stat -c"))).toBe(false);
  });

  it("refuses a mode with more than the ordinary bits", async () => {
    const provider = createHostedSandboxProvider({ backend: shellBackend() });
    await expect(
      provider.createWorkspace({ files: { a: "a" }, fileModes: { a: 0o4755 } }),
    ).rejects.toMatchObject({ code: "invalid_workspace" });
  });
});
