import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { OMEGA_PLUGIN_MANIFEST_PROTOCOL, omegaPluginIntegrity, parseOmegaPluginManifest } from "@omega/core";
import { pluginCommand, type PluginCommandIo } from "./plugin-command.js";
import { OMEGA_PLUGIN_MAX_FILES, pluginIntegrityCheck, pluginRegistryPath, readPluginRegistry } from "./plugin-store.js";

// cap:538 / doc:444: the integrity walk skipped dist/, build/ and node_modules/, so a server built into
// dist/ (or loaded from node_modules/) could be swapped without `omega plugins verify` or chat start-up
// noticing.

const roots: string[] = [];
function tmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
});

function write(root: string, rel: string, content: string): void {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), content);
}

function writePlugin(args: readonly string[]): string {
  const root = tmp("omega-plugin-scope-");
  write(root, "dist/server.js", "// built server\n");
  write(root, "build/helper.js", "// generated helper\n");
  write(root, "node_modules/acme-server/index.js", "// dependency entry\n");
  write(root, "node_modules/left-pad/index.js", "// unrelated dependency\n");
  write(root, "package-lock.json", "{}\n");
  write(root, "omega.plugin.json", JSON.stringify({
    manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
    id: "acme.built",
    name: "Built",
    version: "1.0.0",
    description: "A plugin whose server lives in dist/.",
    engines: { omega: "*" },
    config: [],
    contributes: { mcpServers: [{ name: "built", command: "node", args: [...args] }] }
  }));
  return root;
}

function harness(): { readonly io: PluginCommandIo; readonly env: NodeJS.ProcessEnv; readonly out: () => string } {
  const env = { OMEGA_HOME: tmp("omega-home-") } as NodeJS.ProcessEnv;
  let text = "";
  return {
    env,
    out: () => text,
    io: { env, stdout: (chunk: string) => { text += chunk; }, now: () => "2026-10-02T00:00:00.000Z", confirm: async () => true }
  };
}

/** Rewrite the installed record as the previous version wrote it: no `walk`, digest without dist/ and build/. */
function rewriteAsLegacyRecord(env: NodeJS.ProcessEnv): void {
  const file = pluginRegistryPath(env);
  const registry = JSON.parse(readFileSync(file, "utf8")) as { plugins: Array<Record<string, unknown>> };
  const record = registry.plugins[0]!;
  const manifest = parseOmegaPluginManifest(record["manifest"]);
  if (!manifest.ok) throw new Error("manifest");
  const files = (record["integrity"] as { files: { path: string }[] }).files
    .filter((f) => !f.path.startsWith("dist/") && !f.path.startsWith("build/")) as never;
  record["integrity"] = omegaPluginIntegrity(manifest.manifest, files);
  writeFileSync(file, JSON.stringify(registry));
}

async function verifyStatus(io: PluginCommandIo): Promise<{ code: number; status: string | undefined }> {
  let json = "";
  const code = await pluginCommand(["verify", "--json"], { ...io, stdout: (c: string) => { json += c; } });
  return { code, status: (JSON.parse(json) as { results: { status: string }[] }).results[0]?.status };
}

describe("plugin fingerprint scope", () => {
  for (const rel of ["dist/server.js", "build/helper.js", "package-lock.json"]) {
    it(`a change to ${rel} after install is drift`, async () => {
      const root = writePlugin(["./dist/server.js"]);
      const h = harness();
      expect(await pluginCommand(["add", root, "--yes"], h.io)).toBe(0);
      expect((await verifyStatus(h.io)).code).toBe(0);
      write(root, rel, "// swapped\n");
      expect(await verifyStatus(h.io)).toEqual({ code: 1, status: "drifted" });
    });
  }

  it("a server entry inside node_modules is fingerprinted, and so is every other installed dependency", async () => {
    for (const rel of ["node_modules/acme-server/index.js", "node_modules/left-pad/index.js"]) {
      const root = writePlugin(["${pluginRoot}/node_modules/acme-server/index.js"]);
      const h = harness();
      await pluginCommand(["add", root, "--yes"], h.io);
      expect((await verifyStatus(h.io)).code).toBe(0);
      write(root, rel, "// swapped\n");
      expect(await verifyStatus(h.io), rel).toEqual({ code: 1, status: "drifted" });
    }
  });

  it("a record from the old walk verifies once against it, is re-recorded, and then covers dist/", async () => {
    const root = writePlugin(["./dist/server.js"]);
    const h = harness();
    await pluginCommand(["add", root, "--yes"], h.io);
    rewriteAsLegacyRecord(h.env);

    // Plain verify reads only: it says the record is from the old walk and leaves plugins.json alone.
    const before = readFileSync(pluginRegistryPath(h.env), "utf8");
    const plain = harness();
    expect(await pluginCommand(["verify"], { ...plain.io, env: h.env })).toBe(0);
    expect(plain.out()).toContain("--repin");
    expect(readFileSync(pluginRegistryPath(h.env), "utf8")).toBe(before);

    const first = harness();
    const io = { ...first.io, env: h.env };
    expect(await pluginCommand(["verify", "--repin"], io)).toBe(0);
    expect(first.out()).toContain("re-recorded");
    expect(readPluginRegistry(h.env).plugins[0]?.integrity.walk).toBe(2);
    write(root, "dist/server.js", "// swapped\n");
    expect(await verifyStatus(h.io)).toEqual({ code: 1, status: "drifted" });
  });

  // The first walk skipped dist/ and build/, so a legacy record is checked with that walk's caps too: a
  // build output larger than the new walk's caps must not make a still-matching plugin unreadable.
  it("a legacy record whose dist/ exceeds the file cap still verifies against the old walk", async () => {
    const root = writePlugin(["./dist/server.js"]);
    const h = harness();
    await pluginCommand(["add", root, "--yes"], h.io);
    rewriteAsLegacyRecord(h.env);
    for (let i = 0; i <= OMEGA_PLUGIN_MAX_FILES; i += 1) write(root, `dist/chunks/chunk-${i}.js`, `// ${i}\n`);

    const record = readPluginRegistry(h.env).plugins[0]!;
    expect(pluginIntegrityCheck(record)).toEqual({ status: "ok" });
    expect(await verifyStatus(h.io)).toEqual({ code: 0, status: "ok" });
    // The new walk cannot take this tree, so --repin keeps the legacy record and says why.
    const repin = harness();
    expect(await pluginCommand(["verify", "--repin"], { ...repin.io, env: h.env })).toBe(0);
    expect(repin.out()).toContain(`not re-recorded: plugin contains more than ${OMEGA_PLUGIN_MAX_FILES} files`);
    expect(readPluginRegistry(h.env).plugins[0]?.integrity.walk).toBeUndefined();
  });
});

describe("plugin manifest digest upgrade", () => {
  /** Rewrite the record as the version before `digest: 2` wrote it: walk 2, but the top-level-only manifest digest. */
  function rewriteWithLegacyDigest(env: NodeJS.ProcessEnv): void {
    const file = pluginRegistryPath(env);
    const registry = JSON.parse(readFileSync(file, "utf8")) as { plugins: Array<Record<string, unknown>> };
    const record = registry.plugins[0]!;
    const manifest = parseOmegaPluginManifest(record["manifest"]);
    if (!manifest.ok) throw new Error("manifest");
    const files = (record["integrity"] as { files: never[] }).files;
    record["integrity"] = { ...omegaPluginIntegrity(manifest.manifest, files, { legacyDigest: true }), walk: 2 };
    writeFileSync(file, JSON.stringify(registry));
  }

  it("a record made with the old manifest digest still verifies ok (the files did not change), with a note to re-record", async () => {
    const root = writePlugin(["./dist/server.js"]);
    const h = harness();
    expect(await pluginCommand(["add", root, "--yes"], h.io)).toBe(0);
    rewriteWithLegacyDigest(h.env);
    const before = JSON.parse(readFileSync(pluginRegistryPath(h.env), "utf8")).plugins[0].integrity;
    expect(before.digest).toBeUndefined();
    expect(await verifyStatus(h.io)).toEqual({ code: 0, status: "ok" });
    // Plain verify only reads.
    expect(JSON.parse(readFileSync(pluginRegistryPath(h.env), "utf8")).plugins[0].integrity).toEqual(before);
  });

  it("an old-digest record still reports drift when a file changes, and --repin re-records it as digest 2", async () => {
    const root = writePlugin(["./dist/server.js"]);
    const h = harness();
    await pluginCommand(["add", root, "--yes"], h.io);
    rewriteWithLegacyDigest(h.env);
    expect(await pluginCommand(["verify", "--repin"], h.io)).toBe(0);
    expect(readPluginRegistry(h.env).plugins[0]?.integrity.digest).toBe(2);
    expect(await verifyStatus(h.io)).toEqual({ code: 0, status: "ok" });
    write(root, "dist/server.js", "// swapped\n");
    expect(await verifyStatus(h.io)).toEqual({ code: 1, status: "drifted" });
  });
});

