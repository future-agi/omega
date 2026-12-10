// The environment a StudioWorkerHost hands its worker names the project's promoted context repair policies
// only when the project has a readable .omega/context-repair-policy-records.json. Deterministic: temp-dir files
// and the launch fixture worker, which reports its environment as value digests.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioWorkerHost } from "./host.js";

const fixture = fileURLToPath(new URL("./caller-guard-launch.fixture.mjs", import.meta.url));
const RECORDS = "OMEGA_STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE";
const roots: string[] = [];
const hosts: StudioWorkerHost[] = [];
const restore: Array<() => void> = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const undo of restore.splice(0).reverse()) undo();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(records?: string): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-policy-host-")));
  roots.push(root);
  if (records !== undefined) {
    mkdirSync(path.join(root, ".omega"));
    writeFileSync(path.join(root, ".omega", "context-repair-policy-records.json"), records);
  }
  return root;
}
async function start(root: string, env?: NodeJS.ProcessEnv): Promise<StudioWorkerHost> {
  const host = await StudioWorkerHost.start({
    target: { kind: "project", path: root }, root, workerEntry: fixture, typescript: { loader: "none", execArgv: [] }, graceMs: 0,
    ...(env === undefined ? {} : { env })
  });
  hosts.push(host);
  return host;
}
const workerEnvNames = (root: string, host: StudioWorkerHost): string[] =>
  Object.keys((JSON.parse(readFileSync(path.join(root, `worker-${host.info().pid!}.json`), "utf8")) as { envDigests: object }).envDigests);
const baseEnv = (host: StudioWorkerHost): NodeJS.ProcessEnv | undefined => (host as unknown as { baseEnv(): NodeJS.ProcessEnv | undefined }).baseEnv();

describe("StudioWorkerHost names the project's promoted repair policies", () => {
  it("hands the worker the policy store only when the records file exists and parses", async () => {
    const withFile = project("{}");
    const named = await start(withFile, { HOME: withFile, TMPDIR: withFile, CALLER_GUARD_REPORT_DIR: withFile });
    expect(workerEnvNames(withFile, named)).toContain(RECORDS);
    const without = project();
    expect(workerEnvNames(without, await start(without, { HOME: without, TMPDIR: without, CALLER_GUARD_REPORT_DIR: without }))).not.toContain(RECORDS);
    const malformed = project("{");
    const written: string[] = [];
    const write = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write;
    restore.push(() => { process.stderr.write = write; });
    const broken = await start(malformed, { HOME: malformed, TMPDIR: malformed, CALLER_GUARD_REPORT_DIR: malformed });
    expect(workerEnvNames(malformed, broken)).not.toContain(RECORDS);
    expect(written.filter((line) => line.startsWith("Context repair policy records at "))).toHaveLength(1);
  });

  it("leaves options.env undefined when nothing is added, and adds only the policy names when something is", async () => {
    const root = project();
    // With no env option the worker inherits this process's environment: point it at the report directory and
    // drop the test runner's own Node preload options, which Studio's worker refuses.
    for (const [name, value] of [["CALLER_GUARD_REPORT_DIR", root], ["NODE_OPTIONS", undefined]] as const) {
      const before = process.env[name];
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
      restore.push(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
    }
    expect(baseEnv(await start(root))).toBeUndefined();
    const withFile = project("{}");
    const env = { HOME: withFile, CALLER_GUARD_REPORT_DIR: withFile };
    expect(baseEnv(await start(withFile, env))).toEqual({ ...env, [RECORDS]: path.join(withFile, ".omega", "context-repair-policy-records.json") });
  });
});
