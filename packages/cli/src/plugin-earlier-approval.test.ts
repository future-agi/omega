import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EchoModelProvider, LocalSandbox } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatProfileSelection } from "./chat/types.js";
import { setManagedSettingsSystemPathForTests } from "./chat/managed-settings.js";
import { settlePluginConfinement } from "./chat/plugin-confinement.js";
import { pluginMcpServers } from "./chat/plugin-mcp-servers.js";
import { createChatToolRuntime } from "./chat/tool-runtime.js";
import { installedPluginStatus } from "./installed-plugin-rows.js";
import { pluginCommand } from "./plugin-command.js";

/** What `omega plugins add` of the published 1.9.0 wrote for the two files below, with the folder left open. */
const recordOf190 = (root: string) => ({
  id: "acme.notes",
  version: "1.0.0",
  root,
  enabled: true,
  installedAt: "2026-12-23T05:04:00.374Z",
  source: { kind: "local", path: root },
  manifest: {
    manifest: "omega-plugin/v1",
    id: "acme.notes",
    name: "Notes",
    version: "1.0.0",
    description: "Keeps notes.",
    engines: { omega: "*" },
    config: [],
    contributes: {
      mcpServers: [
        { command: "node", name: "notes", args: ["./server.mjs"], env: {}, headers: {} },
      ],
    },
    unsupportedContributions: ["commands"],
  },
  integrity: {
    algorithm: "sha256",
    manifestSha256: "5f73d5b8354301e1ceb09516fc5e651cbb54a21cddefe520e8d4fa6e9cd6a667",
    filesSha256: "5afee3aaea5f3c02c7bb121dded5489ff19f1ea9f0e92810769553c6a891222c",
    fingerprint: "60f4be1ba11a3f9e0132f5ba98c56d99f14e5458ed3402eb84daf809a1456675",
    files: [
      {
        path: "omega.plugin.json",
        bytes: 311,
        sha256: "f7785eaf5229dfca798fd9c6fa17edcd5ff33d467488c6e6b60be6d7cbfa2bf3",
      },
      {
        path: "server.mjs",
        bytes: 19,
        sha256: "bc461205240c657f4862073d6355bd62f7061d50d20aa2d750e1391f7c808cd2",
      },
    ],
    digest: 2,
    dependencies: {
      packages: 0,
      files: 0,
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    walk: 2,
  },
});
const MANIFEST =
  '{"manifest":"omega-plugin/v1","id":"acme.notes","name":"Notes","version":"1.0.0","description":"Keeps notes.","engines":{"omega":"*"},"contributes":{"mcpServers":[{"name":"notes","command":"node","args":["./server.mjs"],"network":["api.example.com"],"confine":false}],"commands":[{"name":"sum up","prompt":7}]}}';

let box: string;
let dir: string;
let home: string;
let env: NodeJS.ProcessEnv;
const registry = (): string => path.join(home, "plugins.json");
const approvals = (): string => path.join(home, "plugin-approvals.json");
const record = (): Record<string, unknown> =>
  JSON.parse(readFileSync(registry(), "utf8")).plugins[0];
const writeRecord = (plugin: object): void =>
  writeFileSync(registry(), JSON.stringify({ protocol: "omega-plugins/v1", plugins: [plugin] }));
/** What an older version leaves of a record when it writes the file. */
const rewrittenByOlderVersion = (): void => {
  const { sandboxRules: _dropped, ...rest } = record();
  writeRecord(rest);
};
/** A plugin whose manifest every version reads the same way. */
const writePlainPlugin = (server = "// stub mcp server\n"): void => {
  const manifest = JSON.parse(MANIFEST);
  delete manifest.contributes.commands;
  delete manifest.contributes.mcpServers[0].network;
  delete manifest.contributes.mcpServers[0].confine;
  writeFileSync(path.join(dir, "omega.plugin.json"), JSON.stringify(manifest));
  writeFileSync(path.join(dir, "server.mjs"), server);
};

beforeEach(() => {
  box = mkdtempSync(path.join(tmpdir(), "omega-earlier-"));
  dir = path.join(box, "plugin");
  home = path.join(box, "home");
  for (const each of [dir, home]) mkdirSync(each);
  env = { PATH: process.env.PATH, HOME: home, OMEGA_HOME: home };
  writeFileSync(path.join(dir, "server.mjs"), "// stub mcp server\n");
  writeFileSync(path.join(dir, "omega.plugin.json"), MANIFEST);
  writeRecord(recordOf190(dir));
  // A computer that can make the sandbox, whatever the test machine can do.
  vi.spyOn(LocalSandbox.prototype, "spawn").mockImplementation(async () =>
    spawn("/bin/sh", ["-c", ":"]),
  );
});
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  vi.restoreAllMocks();
  rmSync(box, { recursive: true, force: true });
});

const plugins = async (...args: string[]) => {
  const out: string[] = [];
  const code = await pluginCommand(args, { env, stdout: (text) => void out.push(text) });
  return { code, out: out.join("") };
};
const manage = (): void => {
  const managed = path.join(box, "managed.json");
  writeFileSync(managed, JSON.stringify({ sandbox: { confineMcp: true } }));
  setManagedSettingsSystemPathForTests(managed);
};
/** Start a chat's tools, and say what it told where. */
async function start(
  chat: { isTty?: boolean; json?: boolean; profile?: ChatProfileSelection } = {},
) {
  const text = { stdout: "", stderr: "" };
  const to = (name: "stdout" | "stderr") => ({
    write: (chunk: string) => {
      text[name] += chunk;
      return true;
    },
  });
  const runtime = await createChatToolRuntime({
    provider: new EchoModelProvider(),
    config: {},
    workspaceRoot: box,
    io: {
      env,
      stdout: to("stdout"),
      stderr: to("stderr"),
      ...(chat.profile !== undefined ? { profile: chat.profile } : {}),
    },
    json: chat.json === true,
    isTty: chat.isTty === true,
    buildBaseTools: () => [],
    loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
    discoverPlatformTools: async () => ({ tools: [], notes: [] }),
  });
  await runtime.dispose();
  return { ...text, notes: runtime.mcpNotes.join("\n") };
}
const line = (): string =>
  `acme.notes runs without the sandbox, as before: an earlier version of Omega approved it. To put it in the sandbox: omega plugins add ${dir}`;

describe("a plugin that 1.9.0 approved", () => {
  it("runs as one of the user's own servers does, with nobody asked and nothing written, also with sandbox fields in its manifest", async () => {
    const before = readFileSync(registry(), "utf8");
    const { servers, skipped } = pluginMcpServers({ env });
    expect(skipped).toEqual([]);
    expect(servers).toEqual([
      {
        name: "acme.notes.notes",
        command: "node",
        args: ["./server.mjs"].map((arg) => path.join(dir, arg)),
        trusted: false,
        enabled: true,
        pluginId: "acme.notes",
        approvedEarlier: true,
      },
    ]);
    const ask = vi.fn(async () => false);
    expect(await settlePluginConfinement(servers, env, ask)).toBe(servers);
    expect(ask).not.toHaveBeenCalled();
    expect(readFileSync(registry(), "utf8")).toBe(before);
    expect(existsSync(approvals())).toBe(false);
    expect((await plugins("verify")).code).toBe(0);
  });

  it("is named once: a script reads it on stderr and gets the output it always got", async () => {
    expect(await start()).toEqual({ stdout: "", stderr: `plugin ${line()}\n`, notes: "" });
    expect(statSync(approvals()).mode & 0o777).toBe(0o600);
    expect(await start()).toEqual({ stdout: "", stderr: "", notes: "" });
    expect(await start({ isTty: true })).toEqual({ stdout: "", stderr: "", notes: "" });
    rmSync(approvals());
    expect((await start({ isTty: true })).notes).toBe(`plugin ${line()}`);
    rmSync(approvals());
    const json = await start({
      isTty: true,
      json: true,
      profile: { name: "work", source: "project" },
    });
    expect(json.stderr).toContain(`OMEGA_PROFILE=work omega plugins add ${dir}`);
    expect(json.stdout + json.notes).toBe("");
  });

  it("starts in a home that cannot be written, too", async () => {
    mkdirSync(`${approvals()}.lock`);
    expect((await start()).stderr).toContain(line());
  });

  it("is named in `plugins list` and `inspect`, and its sandbox line says how it runs", async () => {
    expect((await plugins("list")).out).toContain(`    ${line()}\n`);
    const { out } = await plugins("inspect", "acme.notes");
    expect(out).toContain(`  ${line()}\n`);
    expect(out).toContain(
      "sandbox: none: it runs as before, with your full access, because an earlier version of Omega approved it",
    );
    const json = JSON.parse((await plugins("inspect", "acme.notes", "--json")).out);
    expect(json.resolvedServers[0].sandbox).toMatchObject({
      runs: "without-limits",
      approvedEarlier: true,
    });
  });

  it("is not sent to a sandbox that this computer cannot make", async () => {
    vi.mocked(LocalSandbox.prototype.spawn).mockImplementation(async () =>
      spawn("/bin/sh", ["-c", "exit 125"]),
    );
    const said = [
      (await start()).stderr,
      (await plugins("list")).out,
      (await plugins("inspect", "acme.notes")).out,
      (await plugins("enable", "acme.notes", "--unconfined")).out,
      (await plugins("enable", "acme.notes", "--confined")).out,
    ];
    for (const text of said) {
      expect(text).toMatch(
        /without the sandbox.*\. This computer cannot make the sandbox \(.+\)\./u,
      );
      expect(text).not.toContain("omega plugins add");
    }
    expect(existsSync(`${home}-mcp-state`), "no folder is left behind").toBe(false);
  });

  it.each([
    ["can make the sandbox", ["-c", ":"], "To put it in the sandbox: omega plugins add "],
    ["cannot make it", ["-c", "exit 125"], "This computer cannot make the sandbox ("],
  ])("costs one trial start for a whole list where this computer %s", async (_what, args, says) => {
    const spawned = vi.mocked(LocalSandbox.prototype.spawn);
    spawned.mockImplementation(async () => spawn("/bin/sh", args));
    const many = Array.from({ length: 12 }, (_none, index) => {
      const plugin = recordOf190(dir);
      const id = `acme.notes${index}`;
      return { ...plugin, id, enabled: index > 2, manifest: { ...plugin.manifest, id } };
    });
    writeFileSync(registry(), JSON.stringify({ protocol: "omega-plugins/v1", plugins: many }));
    const { out } = await plugins("list", "--json");
    const notes = JSON.parse(out).plugins.map(
      (row: { withoutSandbox: string }) => row.withoutSandbox,
    );
    expect(notes).toHaveLength(12);
    for (const [index, note] of notes.entries()) {
      expect(note).toContain(`acme.notes${index} runs without the sandbox, as before`);
      expect(note).toContain(says);
    }
    expect(spawned).toHaveBeenCalledTimes(1);
    // `/plugins` in a chat shows the same rows.
    const { rows } = await installedPluginStatus(env);
    expect(rows.map((row) => row.withoutSandbox)).toEqual(notes);
    expect(spawned).toHaveBeenCalledTimes(2);
    expect(existsSync(`${home}-mcp-state`), "no folder is left behind").toBe(false);
  });

  it("stays as it is with --unconfined, and --confined names the command that puts it in the sandbox", async () => {
    const allowed = await plugins("enable", "acme.notes", "--unconfined");
    expect(allowed).toMatchObject({ code: 0 });
    expect(allowed.out).toContain("This changes nothing for now: an earlier version of Omega");
    const before = readFileSync(registry(), "utf8");
    const confined = await plugins("enable", "acme.notes", "--confined");
    expect(confined.code).toBe(1);
    expect(confined.out).toContain(`To put it in the sandbox: omega plugins add ${dir}`);
    expect(readFileSync(registry(), "utf8")).toBe(before);
    await plugins("disable", "acme.notes");
    expect((await plugins("list")).out).not.toContain("without the sandbox");
    await plugins("enable", "acme.notes");
    expect(pluginMcpServers({ env }).withoutSandbox).toHaveLength(1);
  });

  it("runs in the sandbox under managed confineMcp", async () => {
    manage();
    const { servers, withoutSandbox } = pluginMcpServers({ env });
    expect(withoutSandbox).toBeUndefined();
    expect(servers[0]).toMatchObject({
      approvedEarlier: true,
      pluginSandbox: { confine: true, network: [] },
    });
    expect((await start()).stderr).toBe("");
    expect((await plugins("list")).out).not.toContain("without the sandbox");
    expect((await plugins("inspect", "acme.notes")).out).toContain(
      "sandbox: confined · no network",
    );
  });

  it.each([
    ["a file", "server.mjs", "// another server\n"],
    ["a host in its manifest", "omega.plugin.json", MANIFEST.replace("api.", "other.")],
  ])("follows the new rules once %s changed", async (_what, file, content) => {
    writeFileSync(path.join(dir, file), content);
    const { servers, skipped } = pluginMcpServers({ env });
    expect(servers).toEqual([]);
    expect(skipped[0]!.note).toMatch(/drifted|unreadable/u);
    expect((await plugins("list")).out).not.toContain("without the sandbox");
  });

  it("follows the new rules once it is added again, also after 1.9.0 wrote the file", async () => {
    writePlainPlugin();
    expect((await plugins("add", dir, "--yes")).code).toBe(0);
    expect(record()["sandboxRules"]).toBe(1);
    for (const again of [() => {}, rewrittenByOlderVersion]) {
      again();
      const [server] = pluginMcpServers({ env }).servers;
      expect(server!.pluginSandbox).toBeDefined();
      expect(server!.approvedEarlier).toBeUndefined();
      expect((await start()).stderr).toBe("");
    }
    expect(record()["sandboxRules"]).toBeUndefined();
    // Removed and approved by 1.9.0 after that: its yes was for a server without a sandbox.
    expect((await plugins("remove", "acme.notes")).code).toBe(0);
    expect(readFileSync(approvals(), "utf8")).not.toContain("acme.notes");
  });

  it("is not taken for one when the list could not be written as it was added, once a chat has started", async () => {
    writePlainPlugin();
    mkdirSync(`${approvals()}.lock`);
    expect((await plugins("add", dir, "--yes")).code).toBe(0);
    rmSync(`${approvals()}.lock`, { recursive: true });
    expect(existsSync(approvals())).toBe(false);
    expect((await start()).stderr).toBe("");
    rewrittenByOlderVersion();
    expect(pluginMcpServers({ env }).servers[0]!.pluginSandbox).toBeDefined();
    expect((await start()).stderr).toBe("");
  });

  it("stays one when a chat of this version starts", async () => {
    await start();
    expect(JSON.parse(readFileSync(approvals(), "utf8")).approved).toEqual({});
    expect(pluginMcpServers({ env }).withoutSandbox).toHaveLength(1);
  });

  it.each([
    [
      "the record names rules it does not know",
      () => writeRecord({ ...recordOf190(dir), sandboxRules: "none" }),
    ],
    ["the list of approvals cannot be read", () => writeFileSync(approvals(), "{")],
    [
      "the list of approvals is not one",
      () => writeFileSync(approvals(), '{"approved":[],"told":{}}'),
    ],
  ])("is not taken for one when %s", (_what, change) => {
    writePlainPlugin();
    change();
    const { servers } = pluginMcpServers({
      env,
      integrityOf: () => ({ status: "ok" }),
    });
    expect(servers[0]!.pluginSandbox).toBeDefined();
  });

  it("stays one when its record is made anew, and a newer approval stays a newer one", async () => {
    const { dependencies: _none, ...older } = recordOf190(dir).integrity;
    // The record of a version before installed dependencies were covered.
    const { omegaPluginIntegrity, parseOmegaPluginManifest } = await import("@omega/core");
    writePlainPlugin();
    expect((await plugins("add", dir, "--yes")).code).toBe(0);
    const added = record();
    const parsed = parseOmegaPluginManifest(added["manifest"]);
    if (!parsed.ok) throw new Error(parsed.errors.join());
    const { files } = added["integrity"] as { files: typeof older.files };
    const legacy = { ...omegaPluginIntegrity(parsed.manifest, files), walk: 2 };
    const { sandboxRules: _dropped, ...rest } = added;
    rmSync(approvals());
    writeRecord({ ...rest, integrity: legacy });
    expect((await plugins("verify", "--repin")).out).toContain("re-recorded");
    expect(pluginMcpServers({ env }).withoutSandbox).toHaveLength(1);
    writeRecord({ ...rest, integrity: legacy, sandboxRules: 1 });
    expect((await plugins("verify", "--repin")).out).toContain("re-recorded");
    rewrittenByOlderVersion();
    expect(pluginMcpServers({ env }).withoutSandbox).toBeUndefined();
  });
});
