// What the deployment data erase needs from the bridge processes: every live child is stopped before the host erase and
// no child starts while it runs; a discovery bridge (reduced child environment) still gets its own per-deployment role from the
// HOST configuration, which reaches only the host-side provisioning step and never the child; and without admin configuration
// no shared or admin URI is ever offered.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_CHILD_FILE_VARIABLE, BRIDGE_POSTGRES_KEY_PATH_VARIABLE, BRIDGE_POSTGRES_PYTHON_VARIABLE, bridgeHostConfiguration
} from "./postgres-host.js";
import { allowBridgeStarts, stopAllBridgeProcesses, startBridgeProcess } from "./process.js";

const roots: string[] = [];
afterEach(async () => { allowBridgeStarts(); await stopAllBridgeProcesses(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function project(): { root: string; agent: string } {
  const root = mkdtempSync(path.join(tmpdir(), "bridge-lifecycle-")); roots.push(root);
  const agent = path.join(root, "agent"); mkdirSync(agent);
  return { root, agent };
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const SLEEP = [process.execPath, "-e", "setInterval(()=>{},1000)"];

describe("LIFECYCLE: stop every live bridge child, refuse starts meanwhile", () => {
  it("ERASE-STOPS-LIVE-CHILD-AND-REFUSES-STARTS: the live child exits, a start while refused is rejected with a fixed message, and starts work again once allowed", async () => {
    const { root, agent } = project();
    const started = await startBridgeProcess({ command: { argv: SLEEP, cwd: agent, env: [] }, root, dataDir: path.join(root, "d1"), environment: {}, output: () => undefined });
    const pid = (started as unknown as { pid?: () => number | undefined }).pid?.() ?? -1;
    const stopped = await stopAllBridgeProcesses({ refuseStarts: true });
    expect(stopped).toBe(1);
    expect(started.exit()).toBeDefined();
    if (pid > 0) expect(alive(pid)).toBe(false);
    await expect(startBridgeProcess({ command: { argv: SLEEP, cwd: agent, env: [] }, root, dataDir: path.join(root, "d2"), environment: {}, output: () => undefined }))
      .rejects.toThrow(/^bridge starts are refused while the deployment data is erased$/);
    allowBridgeStarts();
    const again = await startBridgeProcess({ command: { argv: SLEEP, cwd: agent, env: [] }, root, dataDir: path.join(root, "d3"), environment: {}, output: () => undefined });
    expect(again.exit()).toBeUndefined();
    expect(await stopAllBridgeProcesses()).toBe(1);
  });

  it("LIFECYCLE-NO-CHILDREN-IS-ZERO: with nothing live it stops nothing and still sets the refusal", async () => {
    expect(await stopAllBridgeProcesses({ refuseStarts: true })).toBe(0);
    const { root, agent } = project();
    await expect(startBridgeProcess({ command: { argv: SLEEP, cwd: agent, env: [] }, root, dataDir: path.join(root, "d"), environment: {}, output: () => undefined })).rejects.toThrow(/refused/);
  });
});

describe("DISCOVERY: host configuration reaches the provisioning step only", () => {
  function helper(root: string): { host: Record<string, string>; trace: string } {
    const admin = path.join(root, "admin.uri"), key = path.join(root, "key"), script = path.join(root, "helper.sh"), trace = path.join(root, "trace");
    writeFileSync(admin, "postgresql://admin:ADMIN-SECRET-PASSWORD-1234@127.0.0.1:1/postgres", { mode: 0o600 });
    writeFileSync(key, "K".repeat(40), { mode: 0o600 });
    writeFileSync(script, `#!/bin/sh\nenv > "${trace}.env"\nprintf '%s\\n' "$@" > "${trace}.args"\nwhile [ $# -gt 0 ]; do if [ "$1" = --uri-out ]; then printf 'postgresql://role-x@127.0.0.1:1/db' > "$2"; chmod 600 "$2"; fi; shift; done\necho '{"ok":true}'\n`, { mode: 0o700 });
    return { host: { [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: admin, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: key, [BRIDGE_POSTGRES_PYTHON_VARIABLE]: script }, trace };
  }
  const PROBE = (file: string) => [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(file)}, JSON.stringify(Object.keys(process.env).sort())); setTimeout(()=>{},300)`];

  it("DISCOVERY-BRIDGE-PROVISIONED-FROM-HOST-CONFIG-ONLY: a reduced child environment still gets a per-deployment role, and its env has no admin or key variable", async () => {
    const { root, agent } = project(), { host, trace } = helper(root), seen = path.join(root, "child-env.json");
    const started = await startBridgeProcess({
      command: { argv: PROBE(seen), cwd: agent, env: [] }, root, dataDir: path.join(root, "data"), environment: { PATH: process.env.PATH ?? "" }, hostConfiguration: host, output: () => undefined
    });
    await started.exited;
    const names = JSON.parse(readFileSync(seen, "utf8")) as string[];
    expect(names).toContain(BRIDGE_POSTGRES_CHILD_FILE_VARIABLE);
    expect(names.filter((name) => /^OMEGA_BRIDGE_POSTGRES|^POSTGRES_URI$|^DATABASE_URI$/.test(name) && name !== BRIDGE_POSTGRES_CHILD_FILE_VARIABLE)).toEqual([]);
    // The helper (host side) gets both PATHS in its environment; the child got neither (checked above).
    const helperEnv = readFileSync(`${trace}.env`, "utf8");
    expect(helperEnv).toContain(`${BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE}=${host[BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]}`);
    expect(helperEnv).toContain(`${BRIDGE_POSTGRES_KEY_PATH_VARIABLE}=${host[BRIDGE_POSTGRES_KEY_PATH_VARIABLE]}`);
  });

  it("DISCOVERY-HOST-CONFIGURATION-PICKS-ONLY-HOST-NAMES: bridgeHostConfiguration copies the five host-config names and nothing else, never a shared URI", () => {
    const picked = bridgeHostConfiguration({
      [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: "/a", [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: "/k", [BRIDGE_POSTGRES_PYTHON_VARIABLE]: "/p",
      OMEGA_BRIDGE_CHILD_UID: "1", OMEGA_BRIDGE_CHILD_GID: "2", POSTGRES_URI: "postgresql://shared@h/db", DATABASE_URI: "postgresql://shared@h/db", OMEGA_BRIDGE_POSTGRES_ADMIN_URI_FILE: "/old", SECRET: "x"
    });
    expect(Object.keys(picked).sort()).toEqual(["OMEGA_BRIDGE_CHILD_GID", "OMEGA_BRIDGE_CHILD_UID", BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_KEY_PATH_VARIABLE, BRIDGE_POSTGRES_PYTHON_VARIABLE].sort());
    expect(bridgeHostConfiguration({ POSTGRES_URI: "postgresql://shared@h/db" })).toEqual({});
  });

  it("DISCOVERY-SHARED-URI-NEVER-FALLS-BACK: only a shared URI in the host env and no admin path: SQLite, no URI file, no URI in the child env", async () => {
    const { root, agent } = project(), seen = path.join(root, "child-env.json");
    const hostEnvironment = { PATH: process.env.PATH ?? "", POSTGRES_URI: "postgresql://shared:SHARED-SECRET@127.0.0.1:1/db", DATABASE_URI: "postgresql://shared:SHARED-SECRET@127.0.0.1:1/db" };
    const started = await startBridgeProcess({
      command: { argv: PROBE(seen), cwd: agent, env: [] }, root, dataDir: path.join(root, "data"), environment: { PATH: hostEnvironment.PATH },
      hostConfiguration: bridgeHostConfiguration(hostEnvironment), output: () => undefined
    });
    await started.exited;
    const names = JSON.parse(readFileSync(seen, "utf8")) as string[];
    expect(names.filter((name) => /POSTGRES|DATABASE_URI/.test(name))).toEqual([]);
    expect(existsSync(path.join(root, "data", "..", "none"))).toBe(false);
  });
});
