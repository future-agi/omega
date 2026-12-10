// Layout H: when the caller gives a host configuration, the child's owner and the provisioning step read the host configuration names from it
// alone. The bridge's own environment (in a worker, the project's environment) cannot add or change them.
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as proc from "./process.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const SENTINEL = new Error("sentinel-spawn");
const OTHER = { OMEGA_BRIDGE_CHILD_UID: "2001", OMEGA_BRIDGE_CHILD_GID: "2002" };
const realStatus = (pid: number | string): string => { const text = readFileSync(`/proc/${pid}/status`, "utf8"); return pid === "self" ? text.replace(/^NoNewPrivs:\t0$/m, "NoNewPrivs:\t1") : text; };

async function attempt(environment: Record<string, string>, hostConfiguration?: Record<string, string>): Promise<{ programs: string[]; statusReads: number }> {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bridge-host-config-")));
  chmodSync(root, 0o755); roots.push(root);
  const agent = path.join(root, "agent"); mkdirSync(agent);
  const programs: string[] = []; let statusReads = 0;
  const start = (proc as unknown as Record<string, (o: unknown, s: unknown) => Promise<unknown>>).startBridgeProcessWithSeams!;
  await expect(start({
    command: { argv: [process.execPath, "-e", "0"], cwd: agent, env: [] }, root, dataDir: path.join(root, ".omega", "bridge", "process"), environment,
    ...(hostConfiguration === undefined ? {} : { hostConfiguration }), output: () => undefined
  }, {
    prepareChildDataDirs: () => undefined, access: () => undefined, log: () => undefined, sleep: async () => undefined,
    readStatus: (pid: number | string) => { statusReads += 1; return realStatus(pid); },
    spawn: (program: string) => { programs.push(program); throw SENTINEL; }
  })).rejects.toBe(SENTINEL);
  void EventEmitter;
  return { programs, statusReads };
}

describe("HOST-CONFIGURATION-NAMES-ONLY-FROM-THE-GIVEN-CONFIGURATION", () => {
  it("child ids in the bridge's environment do not hand the child off when the given host configuration has none", async () => {
    const result = await attempt({ ...OTHER }, {});
    expect(result.programs).toEqual([process.execPath]);
    expect(result.statusReads).toBe(0);
  });
  it("the given host configuration's ids win over different ids in the bridge's environment", async () => {
    const result = await attempt({ OMEGA_BRIDGE_CHILD_UID: "2003", OMEGA_BRIDGE_CHILD_GID: "2004" }, { ...OTHER });
    expect(result.programs).toEqual(["/usr/bin/setpriv"]);
  });
  it("guard: with no host configuration given, ids in the environment hand the child off as before", async () => {
    const result = await attempt({ ...OTHER });
    expect(result.programs).toEqual(["/usr/bin/setpriv"]);
  });
});
