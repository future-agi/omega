// Import is a metadata write. Checking eligibility later must not turn import into execution.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkDeployProject } from "@omega/agent-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployImportCommand } from "./deploy-import.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function project(extra: Record<string, unknown> = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-import-lg-selection-")));
  roots.push(root);
  const input = path.join(root, "langgraph.json");
  const output = path.join(root, "omega.studio.json");
  writeFileSync(input, JSON.stringify({ graphs: { publicAlias: "./agent.mjs:selected" }, ...extra }));
  writeFileSync(path.join(root, "agent.mjs"), `import { writeFileSync } from 'node:fs';
writeFileSync(new URL('./executed', import.meta.url), 'unexpected');
throw Error('import and check must not execute');\n`);
  const out: string[] = [], err: string[] = [];
  return { root, input, output, out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env: {} } };
}

describe("metadata import followed by LangGraph eligibility", () => {
  it("R13-I01 actual import of an existing module becomes eligible only on subsequent check", () => {
    const f = project();
    expect(deployImportCommand([f.input], f.io)).toBe(0);
    const before = readFileSync(f.output, "utf8");
    expect(JSON.parse(before)).toEqual({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] });
    expect(existsSync(path.join(f.root, "executed"))).toBe(false);
    expect(checkDeployProject(f.root)).toMatchObject({ source: "manifest", bridge: true, entries: [] });
    expect(readFileSync(f.output, "utf8")).toBe(before);
    expect(existsSync(path.join(f.root, "executed"))).toBe(false);
  });
  it("R13-CI01 import stays value-free nonexecuting and create-only", () => {
    const sentinel = "synthetic-row13-import-value";
    const f = project({ env: { SYNTHETIC_ROW13: sentinel }, node_version: "20" });
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no metadata network"));
    expect(deployImportCommand([f.input], f.io)).toBe(0);
    const before = readFileSync(f.output, "utf8");
    expect([...f.out, ...f.err, before].join("\n")).not.toContain(sentinel);
    expect(JSON.parse(before)).toEqual({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] });
    expect(() => deployImportCommand([f.input], f.io)).toThrow("already exists");
    expect(readFileSync(f.output, "utf8")).toBe(before);
    expect(existsSync(path.join(f.root, "executed"))).toBe(false);
    expect(network).not.toHaveBeenCalled();
  });
  it("R13-CI02 importing an env pointer does not read the pointed-to path", () => {
    const f = project({ env: ".env" });
    mkdirSync(path.join(f.root, ".env"));
    expect(deployImportCommand([f.input], f.io)).toBe(0);
    expect(JSON.parse(readFileSync(f.output, "utf8"))).not.toHaveProperty("env");
    expect(existsSync(path.join(f.root, "executed"))).toBe(false);
  });
});
