import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { OMEGA_PLUGIN_MANIFEST_PROTOCOL } from "@omega/core";
import { pluginCommand, type PluginCommandIo } from "./plugin-command.js";
import * as store from "./plugin-store.js";

// The plugin fingerprint covers the plugin's installed dependencies: every package under its
// `node_modules` (scoped ones too, nested `node_modules` within a depth cap), by name, version and the
// content of its files. A symbolic link is recorded by its target and never followed. A tree past the
// caps is refused with a typed error, never fingerprinted in part.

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

function pkg(root: string, dir: string, name: string, version: string): void {
  write(root, `${dir}/package.json`, JSON.stringify({ name, version }));
  write(root, `${dir}/index.js`, `// ${name}@${version}\n`);
}

function writePlugin(): string {
  const root = tmp("omega-plugin-deps-");
  write(root, "server.mjs", "// server\n");
  pkg(root, "node_modules/left-pad", "left-pad", "1.3.0");
  pkg(root, "node_modules/@acme/util", "@acme/util", "2.0.0");
  pkg(root, "node_modules/@acme/util/node_modules/tiny", "tiny", "0.1.0");
  write(root, "omega.plugin.json", JSON.stringify({
    manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
    id: "acme.deps",
    name: "Deps",
    version: "1.0.0",
    description: "A plugin with installed dependencies.",
    engines: { omega: "*" },
    config: [],
    contributes: { mcpServers: [{ name: "deps", command: "node", args: ["./server.mjs"] }] }
  }));
  return root;
}

function fingerprint(root: string): string {
  const loaded = store.loadPluginFromDirectory(root);
  if (!loaded.ok) throw new Error(loaded.errors.join("; "));
  return loaded.integrity.fingerprint;
}

function harness(): { readonly io: PluginCommandIo } {
  const env = { OMEGA_HOME: tmp("omega-home-") } as NodeJS.ProcessEnv;
  return { io: { env, stdout: () => undefined, now: () => "2026-11-19T00:00:00.000Z", confirm: async () => true } };
}

async function verifyStatus(io: PluginCommandIo): Promise<{ code: number; status: string | undefined }> {
  let json = "";
  const code = await pluginCommand(["verify", "--json"], { ...io, stdout: (c: string) => { json += c; } });
  return { code, status: (JSON.parse(json) as { results: { status: string }[] }).results[0]?.status };
}

describe("plugin fingerprint over installed dependencies", () => {
  it("a changed file inside an installed dependency changes the fingerprint", async () => {
    const root = writePlugin();
    const before = fingerprint(root);
    write(root, "node_modules/@acme/util/node_modules/tiny/index.js", "// swapped\n");
    expect(fingerprint(root)).not.toBe(before);

    // Installed, the same change is drift: `verify` exits 1 and chat would not start it.
    const fresh = writePlugin();
    const h = harness();
    expect(await pluginCommand(["add", fresh, "--yes"], h.io)).toBe(0);
    expect(await verifyStatus(h.io)).toEqual({ code: 0, status: "ok" });
    write(fresh, "node_modules/left-pad/index.js", "// swapped\n");
    expect(await verifyStatus(h.io)).toEqual({ code: 1, status: "drifted" });
  });

  it("an added or removed dependency changes the fingerprint", () => {
    const root = writePlugin();
    const before = fingerprint(root);
    pkg(root, "node_modules/@acme/extra", "@acme/extra", "1.0.0");
    const added = fingerprint(root);
    expect(added).not.toBe(before);
    rmSync(path.join(root, "node_modules/left-pad"), { recursive: true, force: true });
    expect(fingerprint(root)).not.toBe(added);
    // A version bump with the same files is a different dependency set too.
    const bumped = writePlugin();
    const original = fingerprint(bumped);
    write(bumped, "node_modules/left-pad/package.json", JSON.stringify({ name: "left-pad", version: "1.3.1" }));
    expect(fingerprint(bumped)).not.toBe(original);
  });

  it("an unchanged tree gives the same fingerprint", () => {
    const root = writePlugin();
    // A symbolic link is recorded by its target, not followed, so a link out of the plugin is not read.
    symlinkSync(tmp("omega-outside-"), path.join(root, "node_modules/linked"), "dir");
    const first = fingerprint(root);
    expect(fingerprint(root)).toBe(first);
    const loaded = store.loadPluginFromDirectory(root);
    expect(loaded.ok && loaded.integrity.dependencies).toMatchObject({ packages: 4 });
  });

  it("a pnpm layout's store, a node_modules elsewhere in the plugin and a linked node_modules are covered", () => {
    // pnpm: the top-level entry is a link into .pnpm, where the files are; those files are hashed.
    const pnpm = writePlugin();
    pkg(pnpm, "node_modules/.pnpm/zed@1.0.0/node_modules/zed", "zed", "1.0.0");
    symlinkSync(".pnpm/zed@1.0.0/node_modules/zed", path.join(pnpm, "node_modules/zed"), "dir");
    write(pnpm, "node_modules/.modules.yaml", "prunedAt: Mon, 01 Jan 2026 00:00:00 GMT\n");
    const before = fingerprint(pnpm);
    write(pnpm, "node_modules/.modules.yaml", "prunedAt: Tue, 02 Jan 2026 00:00:00 GMT\n");
    expect(fingerprint(pnpm)).toBe(before);
    write(pnpm, "node_modules/.pnpm/zed@1.0.0/node_modules/zed/index.js", "// swapped\n");
    expect(fingerprint(pnpm)).not.toBe(before);

    // A node_modules beside a built server (dist/node_modules) is a dependency set too.
    const nested = writePlugin();
    pkg(nested, "dist/node_modules/inner", "inner", "1.0.0");
    const nestedBefore = fingerprint(nested);
    write(nested, "dist/node_modules/inner/index.js", "// swapped\n");
    expect(fingerprint(nested)).not.toBe(nestedBefore);

    // A node_modules that is itself a link is recorded by its target.
    const linked = tmp("omega-plugin-linked-");
    write(linked, "omega.plugin.json", readFileSync(path.join(pnpm, "omega.plugin.json"), "utf8"));
    write(linked, "server.mjs", "// server\n");
    const one = tmp("omega-deps-one-");
    const two = tmp("omega-deps-two-");
    symlinkSync(one, path.join(linked, "node_modules"), "dir");
    const linkedBefore = fingerprint(linked);
    rmSync(path.join(linked, "node_modules"));
    symlinkSync(two, path.join(linked, "node_modules"), "dir");
    expect(fingerprint(linked)).not.toBe(linkedBefore);
  });

  it("a node_modules tree over the cap fails with the typed error", () => {
    const root = writePlugin();
    const limitError = Reflect.get(store, "OmegaPluginDependencyLimitError") as (new (...args: never[]) => Error) | undefined;
    expect(limitError).toBeDefined();
    const loaded = (store.loadPluginFromDirectory as (root: string, options?: unknown) => store.PluginLoadResult)(root, { dependencyLimits: { packages: 2 } });
    expect(loaded.ok).toBe(false);
    if (loaded.ok) return;
    expect(Reflect.get(loaded, "error")).toBeInstanceOf(limitError!);
    expect(Reflect.get(loaded, "error")).toMatchObject({ limit: "packages", max: 2 });
    expect(loaded.errors.join(" ")).toContain("more than 2 installed packages");
  });
});
