import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as bridge from "./index.js";

// The exact env names the bridge host reserves, for an image build that blanks them in its final stage (a Dockerfile needs exact names).
// Every OMEGA_BRIDGE_* (and the layout child-identity) string literal the bridge, serve, Studio, the Node bridge runtime and the Python
// bridge read or set must be in the exported list; a name added to that code without the list fails here.
const exported = bridge as unknown as Record<string, unknown>;
const list = (): readonly string[] => {
  const value = exported["BRIDGE_HOST_RESERVED_ENV_NAMES"];
  return Array.isArray(value) ? value as string[] : [];
};
const predicate = (name: string): boolean => {
  const value = exported["isBridgeHostReservedEnvName"];
  return typeof value === "function" ? (value as (name: string) => boolean)(name) === true : false;
};

const packages = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const repository = path.resolve(packages, "..");
const SCANNED: readonly { dir: string; source: (file: string) => boolean }[] = [
  { dir: path.join(packages, "studio-adapter-bridge/src"), source: (file) => /\.ts$/.test(file) && !/\.(test|d)\.ts$/.test(file) },
  { dir: path.join(packages, "agent-server/src/serve"), source: (file) => /\.ts$/.test(file) && !/\.(test|d)\.ts$/.test(file) },
  { dir: path.join(packages, "studio/src"), source: (file) => /\.tsx?$/.test(file) && !/\.(test|d)\.tsx?$/.test(file) },
  { dir: path.join(packages, "bridge-runtime-node/src"), source: (file) => /\.m?[jt]s$/.test(file) && !/\.test\.m?[jt]s$/.test(file) },
  { dir: path.join(repository, "sdks/python/omega_bridge"), source: (file) => /\.py$/.test(file) && !/(^|\/)test_[^/]*\.py$/.test(file) && !file.includes(`${path.sep}fixtures${path.sep}`) }
];
const NAME = "OMEGA_BRIDGE_[A-Z0-9_]*[A-Z0-9]|OMEGA_LAYOUT_H_[A-Z0-9_]*[A-Z0-9]";
/** Quoted literals, dotted access (process.env.OMEGA_BRIDGE_PORT) and unquoted object keys (OMEGA_BRIDGE_PORT: "1"). */
const LITERAL = new RegExp(`(["'\`])(${NAME})\\1|\\.(${NAME})\\b|\\b(${NAME})\\s*:(?!:)`, "g");
/** A name built from a prefix: a template placeholder, a brace, or a concatenation after the prefix. */
const DYNAMIC = /OMEGA_(?:BRIDGE|LAYOUT_H)_(?:\$\{|\{|["'`]\s*\+)/;

function files(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "__pycache__" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...files(full));
    else if (entry.isFile()) found.push(full);
  }
  return found;
}

function literalNames(): { names: Map<string, string>; dynamic: string[]; perDirectory: Map<string, number> } {
  const names = new Map<string, string>(), dynamic: string[] = [], perDirectory = new Map<string, number>();
  for (const { dir, source } of SCANNED) {
    perDirectory.set(dir, 0);
    for (const file of files(dir).filter(source)) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(LITERAL)) {
        const name = match[2] ?? match[3] ?? match[4]!;
        perDirectory.set(dir, perDirectory.get(dir)! + 1);
        if (!names.has(name)) names.set(name, path.relative(repository, file));
      }
      if (DYNAMIC.test(text)) dynamic.push(path.relative(repository, file));
    }
  }
  return { names, dynamic, perDirectory };
}

describe("BRIDGE_HOST_RESERVED_ENV_NAMES", () => {
  it("HOST-RESERVED-LITERALS: every OMEGA_BRIDGE_* and layout child-identity literal in bridge, serve, Studio and bridge runtime source is listed", () => {
    const { names, perDirectory } = literalNames();
    expect(names.size).toBeGreaterThan(0);
    expect([...perDirectory].filter(([, count]) => count < 1).map(([dir]) => path.relative(repository, dir))).toEqual([]);
    const missing = [...names].filter(([name]) => !list().includes(name)).map(([name, file]) => `${name} (${file})`);
    expect(missing).toEqual([]);
  });

  it("HOST-RESERVED-NO-DYNAMIC-NAMES: no scanned source builds an OMEGA_BRIDGE_ or OMEGA_LAYOUT_H_ name from a prefix", () => {
    expect(literalNames().dynamic).toEqual([]);
  });

  it("HOST-RESERVED-SCAN-FORMS: the scan sees quoted, dotted and unquoted-key names, and the layout forms", () => {
    const seen = (text: string): string[] => [...text.matchAll(LITERAL)].map((match) => match[2] ?? match[3] ?? match[4]!);
    expect(seen('x = "OMEGA_BRIDGE_PORT"')).toEqual(["OMEGA_BRIDGE_PORT"]);
    expect(seen("process.env.OMEGA_BRIDGE_PORT")).toEqual(["OMEGA_BRIDGE_PORT"]);
    expect(seen("{ OMEGA_BRIDGE_PORT: 1 }")).toEqual(["OMEGA_BRIDGE_PORT"]);
    expect(seen("env.OMEGA_LAYOUT_H_CHILD_IDENTITY")).toEqual(["OMEGA_LAYOUT_H_CHILD_IDENTITY"]);
    expect(seen("`OMEGA_LAYOUT_H_NEW_NAME`")).toEqual(["OMEGA_LAYOUT_H_NEW_NAME"]);
    for (const text of ['"OMEGA_BRIDGE_" + name', "`OMEGA_BRIDGE_${name}`", 'f"OMEGA_BRIDGE_{name}"', "`OMEGA_LAYOUT_H_${name}`"]) expect(DYNAMIC.test(text)).toBe(true);
    for (const text of ['name.startsWith("OMEGA_BRIDGE_")', 'const PREFIX = "OMEGA_BRIDGE_";']) expect(DYNAMIC.test(text)).toBe(false);
  });

  it("HOST-RESERVED-PROXY: holds the 8 proxy names in both cases and the layout child-identity name", () => {
    for (const name of [...bridge.BRIDGE_PROXY_VARIABLES, "OMEGA_LAYOUT_H_CHILD_IDENTITY"]) expect(list()).toContain(name);
    expect(bridge.BRIDGE_PROXY_VARIABLES).toHaveLength(8);
  });

  it("HOST-RESERVED-SHAPE: a frozen list of exact env names with no duplicates", () => {
    expect(list().length).toBeGreaterThan(0);
    expect(Object.isFrozen(list())).toBe(true);
    expect(new Set(list()).size).toBe(list().length);
    for (const name of list()) expect(name).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
  });

  it("HOST-RESERVED-PREDICATE: the predicate holds for the list, any OMEGA_BRIDGE_ name and a proxy name in any case", () => {
    expect(list().every(predicate)).toBe(true);
    expect(predicate("OMEGA_BRIDGE_SOME_FUTURE_NAME")).toBe(true);
    expect(predicate("Https_Proxy")).toBe(true);
    for (const name of ["OMEGA_BRIDGE", "omega_bridge_port", "PATH", "HOME", "OMEGA_SERVE_TOKEN", "OMEGA_LAYOUT_H", "MY_HTTPS_PROXY", ""]) expect(predicate(name)).toBe(false);
  });
});
