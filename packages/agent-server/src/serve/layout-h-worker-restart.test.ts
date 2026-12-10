// Layout H: a worker the host restarts after a crash loads the project again by itself. That load refuses JS and TS project code
// before any module or JSON companion is imported, whatever the root manifest declares by then. Real StudioWorkerHost, real forked
// worker: the parent cannot see the child's imports, so a marker file written by the module is the evidence.
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StudioWorkerHost } from "@omega/studio";

const REFUSAL = "JS and TS project code is not supported on shared hosting yet. This deployment runs Python projects only.";
const roots: string[] = [], hosts: StudioWorkerHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const other = () => ({ OMEGA_BRIDGE_CHILD_UID: String(process.getuid!() + 1), OMEGA_BRIDGE_CHILD_GID: String(process.getgid!() + 1) });
const own = () => ({ OMEGA_BRIDGE_CHILD_UID: String(process.getuid!()), OMEGA_BRIDGE_CHILD_GID: String(process.getgid!()) });
const cleanEnv = (extra: Record<string, string>): NodeJS.ProcessEnv => {
  const base: NodeJS.ProcessEnv = { ...process.env };
  delete base.OMEGA_BRIDGE_CHILD_UID; delete base.OMEGA_BRIDGE_CHILD_GID;
  return { ...base, ...extra };
};

/** A project with no entries, started under `env`; its manifest is then changed to declare `declaration` and the worker is killed. */
async function crashAfterManifestChange(env: NodeJS.ProcessEnv, declare: (root: string, marker: string) => void) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-layout-h-restart-")));
  roots.push(root);
  const marker = path.join(root, "imported");
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [] }));
  const host = await StudioWorkerHost.start({ target: { kind: "project", path: root }, root, reload: "off", env, startupMode: "serve" });
  hosts.push(host);
  expect(host.info().state).toBe("ready");
  declare(root, marker);
  const first = host.info().pid!;
  process.kill(first, "SIGKILL");
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline && !(host.info().generation >= 2 && host.info().state !== "starting")) await sleep(50);
  return { host, marker };
}
const moduleEntry = (root: string, marker: string) => {
  writeFileSync(path.join(root, "m.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "x");\nexport const workflow = {};\n`);
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [{ id: "wf", kind: "workflow", module: "./m.mjs", export: "workflow" }] }));
};
const jsonEntry = (root: string, marker: string) => {
  writeFileSync(path.join(root, "tools.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "x");\nexport const tools = [];\n`);
  writeFileSync(path.join(root, "omega.agent.json"), JSON.stringify({ name: "a", instructions: "x", model: "m" }));
  rmSync(path.join(root, "omega.studio.json"), { force: true });
};

describe("the worker's own load under Layout H after a crash", () => {
  it("WORKER-RESTART-REFUSED: a module entry added to the root manifest is refused with the fixed message and nothing is imported", async () => {
    const { host, marker } = await crashAfterManifestChange(cleanEnv(other()), moduleEntry);
    expect(host.info().state).toBe("failed");
    expect(host.info().problem ?? "").toContain(REFUSAL);
    expect(existsSync(marker)).toBe(false);
  }, 90_000);

  it("WORKER-LOAD-REFUSES-JSON-ENTRY: a JSON declaration does not import the JSON companion", async () => {
    const { host, marker } = await crashAfterManifestChange(cleanEnv(other()), jsonEntry);
    expect(host.info().state).toBe("failed");
    expect(host.info().problem ?? "").toContain(REFUSAL);
    expect(existsSync(marker)).toBe(false);
  }, 90_000);

  it("WORKER-LOAD-REFUSES-WHEN-ONLY-THE-HOST-DECIDED: the host's decision reaches the worker with no child ids in its environment", async () => {
    const { host, marker } = await crashAfterManifestChange(cleanEnv({ OMEGA_LAYOUT_H_CHILD_IDENTITY: "1" }), moduleEntry);
    expect(host.info().state).toBe("failed");
    expect(host.info().problem ?? "").toContain(REFUSAL);
    expect(existsSync(marker)).toBe(false);
  }, 90_000);

  for (const [name, extra] of [["unset", {}], ["the host's own ids", own()]] as const) {
    it(`guard: with ${name} the restarted worker loads module entries as before`, async () => {
      const { host, marker } = await crashAfterManifestChange(cleanEnv(extra), moduleEntry);
      expect(host.info().state).toBe("ready");
      expect(existsSync(marker)).toBe(true);
    }, 90_000);
  }

  it("guard: under Layout H a project with no module or JSON entries starts a real worker and restarts it after a crash", async () => {
    const { host } = await crashAfterManifestChange(cleanEnv(other()), () => undefined);
    expect(host.info().state).toBe("ready");
    expect(host.info().generation).toBeGreaterThanOrEqual(2);
  }, 90_000);
});
