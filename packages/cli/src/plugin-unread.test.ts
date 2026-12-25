import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  OMEGA_PLUGIN_MANIFEST_PROTOCOL,
  omegaPluginIntegrity,
  parseOmegaPluginManifest,
  resolveOmegaPluginCommands,
} from "@omega/core";

import { pluginMcpServers } from "./chat/plugin-mcp-servers.js";
import { formatInstalledPluginRows, listedPluginRows } from "./installed-plugin-rows.js";
import { pluginCommand, type PluginCommandIo } from "./plugin-command.js";
import { pluginIntegrityCheck, pluginRegistryPath, readPluginRegistry } from "./plugin-store.js";
import { failedRowsWords, unreadWords } from "./plugin-unread.js";

const roots: string[] = [];
const closed: string[] = [];
function tmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}
/** Nobody but root may read it from now on. */
function close(abs: string, mode = 0): void {
  chmodSync(abs, mode);
  closed.push(abs);
}
afterEach(() => {
  while (closed.length > 0) chmodSync(closed.pop() as string, 0o700);
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
});

function writePlugin(
  server: { command: string; args?: readonly string[] },
  more: { mcpServers?: readonly object[]; commands?: readonly object[] } = {},
): string {
  const root = tmp("omega-plugin-unread-");
  const files = {
    "server.mjs": "// server\n",
    "notes.txt": "notes\n",
    "data/words.txt": "words\n",
    "node_modules/dep/index.js": "// dependency\n",
    "node_modules/dep/lib/more.js": "// more\n",
    "omega.plugin.json": JSON.stringify({
      manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
      id: "acme.closed",
      name: "Closed",
      version: "1.0.0",
      description: "A plugin with files that cannot be read.",
      engines: { omega: "*" },
      contributes: {
        ...more,
        mcpServers: [{ name: "words", ...server }, ...(more.mcpServers ?? [])],
      },
    }),
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), content);
  }
  return root;
}
const NODE_SERVER = { command: "node", args: ["./server.mjs", "./notes.txt"] };

function harness() {
  const env: NodeJS.ProcessEnv = { OMEGA_HOME: tmp("omega-home-") };
  const run = async (...args: string[]): Promise<{ code: number; text: string }> => {
    let text = "";
    const io: PluginCommandIo = {
      env,
      stdout: (chunk) => (text += chunk),
      stderr: () => undefined,
      screen: { columns: 1_000, rows: 50 },
    };
    return { code: await pluginCommand(args, io), text };
  };
  return { env, run };
}

/** The record as earlier versions wrote it: what they could not read is missing from it without a word. */
function forgetInRecord(env: NodeJS.ProcessEnv, file: string): void {
  const registry = JSON.parse(readFileSync(pluginRegistryPath(env), "utf8")) as {
    plugins: { manifest: unknown; integrity: { files: { path: string }[] } & object }[];
  };
  const record = registry.plugins[0]!;
  const manifest = parseOmegaPluginManifest(record.manifest);
  if (!manifest.ok) throw new Error("manifest");
  const { dependencies } = readPluginRegistry(env).plugins[0]!.integrity;
  const files = record.integrity.files.filter((entry) => entry.path !== file) as never;
  record.integrity = {
    ...omegaPluginIntegrity(manifest.manifest, files, { dependencies: dependencies! }),
    walk: 2,
  } as never;
  writeFileSync(pluginRegistryPath(env), JSON.stringify(registry));
}

// Root reads everything, and Windows has no such modes.
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a plugin that cannot be read in full",
  () => {
    it("is not installed when its server's program is the file", async () => {
      const root = writePlugin(NODE_SERVER);
      const { env, run } = harness();
      close(path.join(root, "server.mjs"));
      const added = await run("add", root, "--yes");
      expect(added.code).toBe(1);
      expect(added.text).toContain("a file that the plugin runs cannot be read");
      expect(added.text).toContain(
        'the server "words" runs server.mjs, which cannot be read (permission denied)',
      );
      expect(added.text).not.toContain("not valid");
      expect(readPluginRegistry(env).plugins).toEqual([]);
      expect((await run("validate", root)).code).toBe(1);
    });

    it("is not installed when the server's program is in a closed folder", async () => {
      const root = writePlugin({ command: "node", args: ["./data/words.txt"] });
      const { run } = harness();
      close(path.join(root, "data"));
      const added = await run("add", root, "--yes");
      expect(added.code).toBe(1);
      expect(added.text).toContain("runs data/words.txt, which cannot be read");
    });

    it("starts without the server whose program is closed when an earlier version installed it", async () => {
      const root = writePlugin(NODE_SERVER, {
        mcpServers: [{ name: "other", command: "node", args: ["./data/words.txt"] }],
        commands: [{ name: "greet", summary: "Greets", prompt: "Say hello" }],
      });
      const { env, run } = harness();
      await run("add", root, "--yes");
      forgetInRecord(env, "server.mjs");
      close(path.join(root, "server.mjs"));
      const verified = await run("verify");
      expect(verified.code).toBe(1);
      expect(verified.text).toMatch(
        /^ {2}unreadable acme\.closed {2}the server "words" is not started: it runs server\.mjs, which cannot be read \(permission denied\)$/mu,
      );
      expect(verified.text).toContain("1 plugin(s) will start without the server named above.");
      expect(verified.text).not.toMatch(/changed on disk|NOT be started/u);
      const why =
        'the server "words" is not started: it runs server.mjs, which cannot be read (permission denied)';
      expect((await run("list")).text).toContain(`available, but ${why}\n`);
      const inspected = (await run("inspect", "acme.closed")).text;
      expect(inspected).toContain("Servers that WOULD start now (1)");
      expect(inspected).toContain(`(not starting) acme.closed: ${why}`);
      for (const options of [{ env }, { env: harness().env, pluginDirectories: [root] }]) {
        const { servers, skipped } = pluginMcpServers(options);
        expect(servers.map((server) => server.name)).toEqual(["acme.closed.other"]);
        expect(skipped.map((skip) => skip.note)).toEqual([`acme.closed: ${why}`]);
      }
      const { commands, skipped } = resolveOmegaPluginCommands(readPluginRegistry(env).plugins, {
        env: {},
        omegaVersion: "1.9.0",
        integrityOf: pluginIntegrityCheck,
      });
      expect(commands.map((command) => command.prompt)).toEqual(["Say hello"]);
      expect(skipped).toEqual([]);
    });

    it("does not start at all when its server's program was approved and is closed later", async () => {
      const root = writePlugin(NODE_SERVER);
      const { env, run } = harness();
      await run("add", root, "--yes");
      close(path.join(root, "server.mjs"));
      const verified = await run("verify");
      expect(verified.code).toBe(1);
      expect(verified.text).toContain('the server "words" runs server.mjs, which cannot be read');
      expect(verified.text).toContain("1 plugin(s) cannot be read and will NOT be started.");
      expect(pluginMcpServers({ env }).servers).toEqual([]);
    });

    it("is installed without other files and folders, and every surface names them", async () => {
      const root = writePlugin(NODE_SERVER);
      const { env, run } = harness();
      for (const rel of ["notes.txt", "data", "node_modules/dep/lib"]) close(path.join(root, rel));
      const unread = [
        { path: "data/", reason: "permission denied" },
        { path: "node_modules/dep/lib/", reason: "permission denied" },
        { path: "notes.txt", reason: "permission denied" },
      ];
      const words = unreadWords(unread);
      expect(words).toBe(
        "not read: data/ (permission denied), node_modules/dep/lib/ (permission denied), notes.txt (permission denied), so a change there is not noticed",
      );
      const added = await run("add", root, "--yes");
      expect(added.code).toBe(0);
      expect(added.text.split("Installed ")[0]).toContain(words); // before the question
      expect(added.text).toContain(`Status: available, but ${words}`);
      const verified = await run("verify");
      expect(verified.code).toBe(0);
      expect(verified.text).toMatch(/^ {2}partial {2}acme\.closed/mu);
      expect(verified.text).toContain(words);
      expect(JSON.parse((await run("verify", "--json")).text)).toMatchObject({
        failed: 0,
        results: [{ status: "partial", unread }],
      });
      expect((await run("list")).text).toContain(`available, but ${words}`);
      expect((await run("inspect", "acme.closed")).text).toContain(`available, but ${words}`);
      expect((await run("validate", root)).text).toContain(words);
      const inChat = formatInstalledPluginRows(await listedPluginRows(env));
      expect(inChat[0]).toContain(`available, but ${words}`);
      // It starts as before.
      expect(pluginIntegrityCheck(readPluginRegistry(env).plugins[0]!)).toEqual({
        status: "ok",
        unread,
      });
    });

    it("names a closed file of an installed dependency and the files of a folder that only lists", async () => {
      const root = writePlugin(NODE_SERVER);
      const { run } = harness();
      close(path.join(root, "node_modules/dep/index.js"));
      close(path.join(root, "data"), 0o400); // its names can be listed, its files not opened
      const { code, text } = await run("add", root, "--yes", "--json");
      expect(code).toBe(0);
      expect(JSON.parse(text)).toMatchObject({
        installed: true,
        availability: {
          status: "available",
          unread: [{ path: "data/words.txt" }, { path: "node_modules/dep/index.js" }],
        },
      });
    });

    it.each([
      ["words-server", "./notes.txt"],
      ["sh", "-c", "exec words-server $0", "./notes.txt"],
      ["python3", "-m", "words", "./notes.txt"],
      ["node", "--env-file-if-exists", "./notes.txt", "./server.mjs"],
      ["node", "--trace-event-categories", "./notes.txt", "./server.mjs"],
      ["bash", "--rcfile", "./notes.txt", "./server.mjs"],
      ["python3", "-W", "notes.txt", "./server.mjs"],
      ["node", "notes.txt"],
      ["bash", "-lc", "./notes.txt"],
    ])("is installed when the closed file may not be the program: %s %s %s", async (...line) => {
      const [command, ...args] = line as [string, ...string[]];
      const root = writePlugin({ command, args });
      close(path.join(root, "notes.txt"), 0o111);
      const added = await harness().run("add", root, "--yes");
      expect(added.code).toBe(0);
      expect(added.text).toContain("available, but not read: notes.txt");
    });
    it.each([
      ["node", "--no-warnings", "--enable-source-maps", "./server.mjs"],
      ["python3", "-u", "${pluginRoot}/server.mjs"],
      ["bash", "-x", "--", "./server.mjs"],
    ])("is not installed when the closed file is the program: %s %s %s", async (...line) => {
      const [command, ...args] = line as [string, ...string[]];
      const root = writePlugin({ command, args });
      close(path.join(root, "server.mjs"), 0o111);
      const added = await harness().run("add", root, "--yes");
      expect(added.code).toBe(1);
      expect(added.text).toContain("runs server.mjs, which cannot be read");
    });

    // Reading it is what fails, so whether it is a compiled program, which would start, cannot be told.
    it("is installed when its program may be run but not read", async () => {
      const root = writePlugin({ command: "./server.mjs" });
      const { run } = harness();
      close(path.join(root, "server.mjs"), 0o100);
      const added = await run("add", root, "--yes");
      expect(added.code).toBe(0);
      expect(added.text).toContain("available, but not read: server.mjs");
    });

    it("has changed when a file that was approved is closed later", async () => {
      const root = writePlugin(NODE_SERVER);
      const { run } = harness();
      await run("add", root, "--yes");
      close(path.join(root, "notes.txt"));
      const verified = await run("verify");
      expect(verified.code).toBe(1);
      expect(verified.text).toContain("drifted");
    });
  },
);

it("a plugin that was read in full says nothing about it", async () => {
  const root = writePlugin(NODE_SERVER);
  const { run } = harness();
  expect((await run("add", root, "--yes")).text).toContain("Status: available\n");
  const { results } = JSON.parse((await run("verify", "--json")).text) as { results: object[] };
  expect(results).toEqual([
    { id: "acme.closed", status: "ok", detail: expect.stringMatching(/^sha256:[0-9a-f]{16}$/u) },
  ]);
});

it("says for each kind of failed row what is to be done", () => {
  const partly = { status: "unreadable", unreadServers: [{}] };
  const said = failedRowsWords([{ status: "unreadable" }, partly, { status: "drifted" }, partly]);
  expect(said.split("\n").filter((_, index) => index % 2 === 0)).toEqual([
    "1 plugin(s) changed on disk since install and will NOT be started until re-approved.",
    "1 plugin(s) cannot be read and will NOT be started.",
    "2 plugin(s) will start without the server named above.",
  ]);
});
it("a long list of unread files is cut", () => {
  const unread = Array.from({ length: 7 }, (_, index) => ({ path: `f${index}`, reason: "EBUSY" }));
  expect(unreadWords(unread)).toContain("f4 (EBUSY), and 2 more, so");
  expect(unreadWords(unread)).not.toContain("f5");
});
