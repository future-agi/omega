/** A managed sandbox on a hosted provider keeps the permissions of its files when it sleeps. No network: scripts run here. */
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

/** `tools` stands before the system's programs on the path of the commands. */
function shellBackend(tools?: string): HostedBackend {
  return {
    service: "permissions",
    networkBlocked: false,
    create: async () => "sbx-permissions",
    async run(_id, request) {
      scripts.push(request.script);
      const done = spawnSync("sh", ["-c", request.script], {
        env: { PATH: `${tools === undefined ? "" : `${tools}:`}/usr/bin:/bin`, HOME: base },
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

/**
 * A service that writes uploads as another user than it runs commands as: a command may not change the permissions of
 * an uploaded file. A test cannot give files away without being root, so `chmod` itself refuses each path written here;
 * `mine` names the uploads that belong to the user of the commands all the same.
 */
function otherOwnerBackend(mine: RegExp): HostedBackend {
  const tools = path.join(base, "tools");
  const uploads = path.join(base, "uploads");
  mkdirSync(tools);
  writeFileSync(uploads, "");
  const refusal = `for last; do :; done\nif grep -qxF -- "$last" '${uploads}'; then echo "chmod: Operation not permitted" >&2; exit 1; fi`;
  writeFileSync(path.join(tools, "chmod"), `#!/bin/sh\n${refusal}\nexec /bin/chmod "$@"\n`, {
    mode: 0o755,
  });
  const backend = shellBackend(tools);
  return {
    ...backend,
    async writeFile(id, file, bytes) {
      await backend.writeFile(id, file, bytes);
      if (!mine.test(file)) appendFileSync(uploads, `${file}\n`);
    },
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

  it("wakes a sandbox with as many files as it can put to sleep", async () => {
    // Linux takes no longer argument, and each script is one argument of `sh -c`.
    const argumentLimit = 128 * 1024;
    const provider = createHostedSandboxProvider({ backend: shellBackend() });
    const managed = createManagedSandbox({
      provider,
      artifacts: createArtifactFs({ root: path.join(base, "artifacts") }),
      rootDir: path.join(base, "managed"),
    });
    const { workspace } = await managed.allocate({ id: "many", spec: {} });
    // Three bytes to a letter, so that a count of letters is too low.
    const folder = path.join(workspace!.rootDir, "\u6f22".repeat(80));
    const file = (index: number): string => `${String(index).padStart(4, "0")}.sh`;
    mkdirSync(folder);
    // As many as the scripts of the sleep have room for: they name each file with two quotes and a space around it.
    const count = Math.floor(
      (argumentLimit - 1_500) / (Buffer.byteLength(path.join(folder, file(0))) + 3),
    );
    for (let index = 0; index < count; index += 1)
      writeFileSync(path.join(folder, file(index)), "x", { mode: index % 2 === 0 ? 0o755 : 0o600 });

    await managed.hibernate("many");
    const root = (await managed.resume("many")).workspace!.rootDir;
    const back = path.join(root, path.basename(folder));
    expect(readdirSync(back)).toHaveLength(count);
    for (let index = 0; index < count; index += 1)
      expect([index, lstatSync(path.join(back, file(index))).mode & 0o7777]).toEqual([
        index,
        index % 2 === 0 ? 0o755 : 0o600,
      ]);
    const setting = scripts
      .filter((script) => script.includes("chmod "))
      .map((script) => Buffer.byteLength(script));
    expect(setting.reduce((sum, bytes) => sum + bytes, 0)).toBeGreaterThan(argumentLimit);
    expect(Math.max(...setting)).toBeLessThanOrEqual(argumentLimit / 2);
    await managed.destroy("many");
  }, 120_000);

  it("wakes a sandbox of a service that writes files as another user", async () => {
    const provider = createHostedSandboxProvider({ backend: otherOwnerBackend(/$^/u) });
    const managed = createManagedSandbox({
      provider,
      artifacts: createArtifactFs({ root: path.join(base, "artifacts") }),
      rootDir: path.join(base, "managed"),
    });
    const { workspace } = await managed.allocate({ id: "other", spec: { files: { a: "a" } } });
    writeFileSync(path.join(workspace!.rootDir, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    await managed.hibernate("other");
    const root = (await managed.resume("other")).workspace!.rootDir;
    expect(["a", "run.sh"].map((name) => readFileSync(path.join(root, name), "utf8"))).toEqual([
      "a",
      "#!/bin/sh\n",
    ]);
    // As the service wrote it: the mode is lost, the file is not.
    expect(lstatSync(path.join(root, "run.sh")).mode & 0o111).toBe(0);
    await managed.destroy("other");
  });

  it("sets the permissions it may set, whatever file is refused", async () => {
    const provider = createHostedSandboxProvider({ backend: otherOwnerBackend(/mine/u) });
    // Paths so long that a script has room for some thirty. Refused files are the first, the last and in every script.
    const folder = Array.from({ length: 10 }, () => "d".repeat(200)).join("/");
    const names = Array.from(
      { length: 100 },
      (_, index) => `${folder}/${index}${index % 3 === 1 ? "-mine" : ""}`,
    );
    const files = Object.fromEntries(names.map((name) => [name, "x"]));
    const fileModes = Object.fromEntries(names.map((name) => [name, 0o711]));
    const { rootDir } = await provider.createWorkspace({ files, fileModes });
    const set = names.filter(
      (name) => (lstatSync(path.join(rootDir, name)).mode & 0o777) === 0o711,
    );
    expect(set).toEqual(names.filter((name) => name.endsWith("mine")));
    expect(scripts.filter((script) => script.includes("chmod ")).length).toBeGreaterThan(1);
  }, 60_000);

  it("does not make a workspace when the permissions cannot be asked for", async () => {
    const backend = shellBackend();
    const run: HostedBackend["run"] = async (id, request) =>
      request.script.includes("chmod ") ? { exitCode: 137, output: "" } : backend.run(id, request);
    const provider = createHostedSandboxProvider({ backend: { ...backend, run } });
    await expect(
      provider.createWorkspace({ files: { a: "a" }, fileModes: { a: 0o755 } }),
    ).rejects.toMatchObject({ code: "spawn_failed" });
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
