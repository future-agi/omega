// Layout H: the first discovery of a worker load (withProjectCoreEntries, which announceSecrets reaches before the project-core import)
// refuses JS and TS project code before it admits or loads anything.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withProjectCoreEntries } from "./project-core-entry-scope.js";

const REFUSAL = "JS and TS project code is not supported on shared hosting yet. This deployment runs Python projects only.";
const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function moduleProject(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-core-discovery-")));
  roots.push(root);
  writeFileSync(path.join(root, "wf.mjs"), "export const workflow = {};\n");
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [{ id: "wf", kind: "workflow", module: "./wf.mjs", export: "workflow" }] }));
  return root;
}
const otherIds = (): void => {
  vi.stubEnv("OMEGA_BRIDGE_CHILD_UID", String(process.getuid!() + 1));
  vi.stubEnv("OMEGA_BRIDGE_CHILD_GID", String(process.getgid!() + 1));
};

describe("PROJECT-CORE-DISCOVERY-REFUSED", () => {
  it("under Layout H the first discovery refuses a module entry before the load callback runs", async () => {
    otherIds();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const load = vi.fn(async () => "loaded");
    await expect(withProjectCoreEntries({ kind: "project", path: moduleProject() }, load)).rejects.toThrow(REFUSAL);
    expect(load).not.toHaveBeenCalled();
  });

  it("under Layout H decided by the host's variable the first discovery refuses too", async () => {
    vi.stubEnv("OMEGA_LAYOUT_H_CHILD_IDENTITY", "1");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const load = vi.fn(async () => "loaded");
    await expect(withProjectCoreEntries({ kind: "project", path: moduleProject() }, load)).rejects.toThrow(REFUSAL);
    expect(load).not.toHaveBeenCalled();
  });

  it("guard: outside Layout H the discovery admits the entry as before", async () => {
    vi.stubEnv("OMEGA_BRIDGE_CHILD_UID", "");
    vi.stubEnv("OMEGA_BRIDGE_CHILD_GID", "");
    const load = vi.fn(async (entries: readonly string[]) => entries.length);
    await expect(withProjectCoreEntries({ kind: "project", path: moduleProject() }, load)).resolves.toBe(1);
  });
});

describe("HALF-SET-IDS-REFUSED in the worker's load decision", () => {
  it.each([
    ["UID without GID", { OMEGA_BRIDGE_CHILD_UID: "1234" }],
    ["a non-numeric GID", { OMEGA_BRIDGE_CHILD_UID: "1234", OMEGA_BRIDGE_CHILD_GID: "abc" }]
  ])("%s refuses the load before the load callback runs", async (_name, env) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const load = vi.fn(async () => "loaded");
    await expect(withProjectCoreEntries({ kind: "project", path: moduleProject() }, load)).rejects.toThrow(/child identity/i);
    expect(load).not.toHaveBeenCalled();
  });
});
