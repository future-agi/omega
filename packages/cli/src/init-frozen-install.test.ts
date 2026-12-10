import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initCommand } from "./init-command.js";

// A project `omega init` creates passes its own frozen install: CI runs `pnpm install --frozen-lockfile` (or pnpm makes the
// install frozen itself under CI), and a project with overrides but no pnpm-lock.yaml fails that with
// ERR_PNPM_LOCKFILE_CONFIG_MISMATCH. The install runs offline, from this checkout's own pnpm store: no network call.

const CHECKOUT = realpathSync(fileURLToPath(new URL("../../..", import.meta.url)));
const PINNED_PNPM = (JSON.parse(readFileSync(path.join(CHECKOUT, "package.json"), "utf8")) as { readonly packageManager: string }).packageManager.split("@")[1] ?? "";

let directory: string;
beforeEach(async () => { directory = await mkdtemp(path.join(tmpdir(), "omega-init-frozen-")); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

async function init(target: string): Promise<void> {
  let stderr = "";
  const code = await initCommand([target, "--id", "greeter", "--name", "Greeter", "--model", "echo", "--sandbox", "none"], {
    stdout: { write: () => undefined },
    stderr: { write: (chunk: string) => void (stderr += chunk) },
    sandboxNetworkHost: { platform: "darwin", hasExecutable: () => true },
    pnpmVersion: () => PINNED_PNPM
  });
  expect(code, stderr).toBe(0);
}

/** The store this checkout's own install used (node_modules/.modules.yaml), or undefined where there is none. */
function checkoutStore(): string | undefined {
  try {
    const store = /^storeDir: (.+)$/mu.exec(readFileSync(path.join(CHECKOUT, "node_modules", ".modules.yaml"), "utf8"))?.[1]?.trim();
    return store !== undefined && existsSync(store) ? store.replace(/^['"]|['"]$/gu, "") : undefined;
  } catch { return undefined; }
}

/** pnpm as the test runner reached it (npm_execpath under `pnpm test`), else the one on PATH. */
function pnpm(args: readonly string[], cwd: string, home: string): { readonly status: number | null; readonly output: string } {
  const execpath = process.env.npm_execpath;
  const [command, prefix] = execpath !== undefined && /pnpm\.c?js$/u.test(execpath) ? [process.execPath, [execpath]] : ["pnpm", []];
  const result = spawnSync(command, [...prefix, ...args], {
    cwd, encoding: "utf8", timeout: 120_000,
    env: { PATH: process.env.PATH ?? "", HOME: home, CI: "1", npm_config_manage_package_manager_versions: "false", npm_config_update_notifier: "false" }
  });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

describe("a project omega init creates passes its own frozen install", () => {
  it("pnpm install --frozen-lockfile --offline exits 0 in a fresh scaffold", async () => {
    const target = path.join(directory, "greeter");
    await init(target);
    const store = checkoutStore();
    const home = path.join(directory, "home");
    expect(existsSync(path.join(target, "pnpm-lock.yaml")), "the scaffold ships pnpm-lock.yaml").toBe(true);
    if (store === undefined) return; // No checkout store to install from offline: the lockfile checks below still run.
    const install = pnpm(["install", "--frozen-lockfile", "--offline", "--store-dir", store], target, home);
    expect(install.output).not.toContain("ERR_PNPM_LOCKFILE_CONFIG_MISMATCH");
    expect(install.status, install.output).toBe(0);
    expect(existsSync(path.join(target, "node_modules", "@omega", "core", "package.json"))).toBe(true);
    expect(existsSync(path.join(target, "node_modules", ".bin", "tsx"))).toBe(true);
  }, 180_000);

  it("the lockfile's overrides and importer specifiers equal the project's package.json and pnpm-workspace.yaml", async () => {
    const target = path.join(directory, "greeter");
    await init(target);
    const lockfile = await readFile(path.join(target, "pnpm-lock.yaml"), "utf8");
    const manifest = JSON.parse(await readFile(path.join(target, "package.json"), "utf8")) as {
      readonly dependencies: Record<string, string>; readonly devDependencies: Record<string, string>; readonly overrides?: Record<string, string>
    };
    expect(lockfile.split("\n")[0]).toBe("lockfileVersion: '9.0'");
    const section = (name: string): string[] => {
      const lines = lockfile.split("\n"), start = lines.indexOf(`${name}:`);
      if (start === -1) return [];
      const end = lines.findIndex((line, index) => index > start && /^\S/u.test(line));
      return lines.slice(start + 1, end === -1 ? undefined : end).filter((line) => line.trim() !== "");
    };
    const overrides = Object.fromEntries(section("overrides").map((line) => {
      const match = /^ {2}("(?:[^"\\]|\\.)*"): ("(?:[^"\\]|\\.)*")$/u.exec(line);
      expect(match, line).not.toBeNull();
      return [JSON.parse(match![1]!) as string, JSON.parse(match![2]!) as string];
    }));
    expect(overrides).toEqual(manifest.overrides ?? {});
    const workspace = await readFile(path.join(target, "pnpm-workspace.yaml"), "utf8");
    for (const [name, spec] of Object.entries(overrides)) expect(workspace).toContain(`  ${JSON.stringify(name)}: ${JSON.stringify(spec)}`);
    const importer = section("importers").join("\n");
    for (const [name, spec] of [...Object.entries(manifest.dependencies), ...Object.entries(manifest.devDependencies)]) {
      expect(importer).toContain(`      ${JSON.stringify(name)}:\n        specifier: ${JSON.stringify(spec)}\n`);
    }
    expect(section("settings")).toEqual(["  autoInstallPeers: true", "  excludeLinksFromLockfile: false"]);
  });
});
