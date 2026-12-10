import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EMPTY_OMEGA_PLUGIN_REGISTRY, OMEGA_PLUGIN_REGISTRY_PROTOCOL, withFileLock } from "@omega/core";
import { pluginRegistryPath, readPluginRegistry, updatePluginRegistry, writePluginRegistry } from "./plugin-store.js";

/** The plugin registry is rewritten whole; a failed write must not cost the operator the plugins already installed. */

const dirs: string[] = [];
afterEach(() => { while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true }); });
function envWithHome(): NodeJS.ProcessEnv {
  const home = mkdtempSync(path.join(tmpdir(), "omega-plugin-write-"));
  dirs.push(home);
  return { HOME: home, XDG_CONFIG_HOME: home, OMEGA_HOME: home, USERPROFILE: home };
}
const registry = { protocol: OMEGA_PLUGIN_REGISTRY_PROTOCOL, plugins: [] } as const;

describe("writePluginRegistry", () => {
  it("writes mode 0600, leaves no temp file behind, and reads back", () => {
    const env = envWithHome();
    writePluginRegistry(registry, env);
    const file = pluginRegistryPath(env);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(readPluginRegistry(env)).toEqual(registry);
  });

  it("replaces the file by rename: a reader holding the old file sees the old bytes whole, never a truncation", () => {
    const env = envWithHome();
    writePluginRegistry(registry, env);
    const file = pluginRegistryPath(env);
    const before = statSync(file).ino;
    writePluginRegistry({ ...registry }, env);
    expect(statSync(file).ino).not.toBe(before);
  });

  it("keeps the old registry whole when the new one cannot be written, and cleans up its temp file", () => {
    const env = envWithHome();
    writePluginRegistry(registry, env);
    const file = pluginRegistryPath(env);
    const original = readFileSync(file, "utf8");
    const dir = path.dirname(file);
    chmodSync(dir, 0o500); // no new files in the directory: the temp file cannot be created
    try {
      if (process.getuid?.() === 0) return; // root ignores directory modes
      expect(() => writePluginRegistry({ ...registry }, env)).toThrow();
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  const bad = ["{not json", "[]", "null", JSON.stringify({ protocol: "other/v9", plugins: [] }), JSON.stringify({ protocol: OMEGA_PLUGIN_REGISTRY_PROTOCOL, plugins: "no" })];

  it("a read-only read of a corrupt or foreign file is empty, never a throw", () => {
    const env = envWithHome();
    writePluginRegistry(registry, env);
    for (const content of bad) {
      writeFileSync(pluginRegistryPath(env), content);
      expect(readPluginRegistry(env)).toEqual(EMPTY_OMEGA_PLUGIN_REGISTRY);
    }
  });

  it("a change REFUSES a corrupt or foreign file and leaves its bytes alone, instead of replacing every plugin", async () => {
    for (const content of bad) {
      const env = envWithHome();
      mkdirSync(path.dirname(pluginRegistryPath(env)), { recursive: true });
      writeFileSync(pluginRegistryPath(env), content);
      await expect(updatePluginRegistry(env, (r) => ({ registry: r, result: 1 }))).rejects.toThrow(/Refusing to change the plugin registry/);
      expect(readFileSync(pluginRegistryPath(env), "utf8")).toBe(content);
    }
  });

  it("a change creates the registry when there is no file", async () => {
    const env = envWithHome();
    expect(await updatePluginRegistry(env, (r) => ({ registry: r, result: "made" }))).toBe("made");
    expect(readPluginRegistry(env)).toEqual(registry);
  });

  it("a change waits for another process's lock, then applies on top of what that process wrote", async () => {
    const env = envWithHome();
    const file = pluginRegistryPath(env);
    mkdirSync(path.dirname(file), { recursive: true });
    let ran = false;
    let pending: Promise<string> | undefined;
    await withFileLock(`${file}.lock`, async () => {
      pending = updatePluginRegistry(env, (r) => { ran = true; return { registry: r, result: "done" }; });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(ran).toBe(false); // held out while the other writer holds the lock
    });
    expect(await pending).toBe("done");
    expect(ran).toBe(true);
  });

  it("removes its temp file when the rename fails", () => {
    const env = envWithHome();
    const file = pluginRegistryPath(env);
    mkdirSync(file, { recursive: true }); // the target is a directory: the write succeeds, the rename cannot
    expect(() => writePluginRegistry(registry, env)).toThrow();
    expect(readdirSync(path.dirname(file)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });
});
