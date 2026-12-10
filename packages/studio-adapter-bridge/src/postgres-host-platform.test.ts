// Platform-provisioned mode: on a platform the PLATFORM provisions and erases host-side; the container has only the
// child's own URI path (OMEGA_BRIDGE_POSTGRES_URI_PATH). The host passes that file as-is and never provisions, never looks for
// admin or key files, never erases. A container that also holds the admin variables with the platform marker is refused.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BRIDGE_PLATFORM_PROVISIONED_VARIABLE, BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_CHILD_FILE_VARIABLE, BRIDGE_POSTGRES_KEY_PATH_VARIABLE,
  BRIDGE_POSTGRES_PYTHON_VARIABLE, eraseBridgePostgres, provisionBridgePostgres
} from "./postgres-host.js";
import { startBridgeProcess } from "./process.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const scratch = (): string => { const root = mkdtempSync(path.join(tmpdir(), "bridge-pg-platform-")); roots.push(root); return root; };
const REFUSED = "bridge postgres configuration refused";
const URI_PATH = "OMEGA_BRIDGE_POSTGRES_URI_PATH";

function platformFile(root: string): string {
  const file = path.join(root, "child.uri");
  writeFileSync(file, "postgresql://role-p@127.0.0.1:1/db", { mode: 0o600 });
  return file;
}
function tracingHelper(root: string): { helper: string; trace: string } {
  const helper = path.join(root, "helper.sh"), trace = path.join(root, "trace");
  writeFileSync(helper, `#!/bin/sh\necho called > "${trace}"\nwhile [ $# -gt 0 ]; do if [ "$1" = --uri-out ]; then printf 'postgresql://role-x@127.0.0.1:1/db' > "$2"; chmod 600 "$2"; fi; shift; done\necho '{"ok":true}'\n`, { mode: 0o700 });
  return { helper, trace };
}
const exists = (file: string): boolean => { try { readFileSync(file); return true; } catch { return false; } };

describe("PLATFORM-MODE", () => {
  it("CHILD-VARIABLE-IS-OMEGA_BRIDGE_POSTGRES_URI_PATH: the hand-off name is the *_PATH one, and POSTGRES_URI_FILE is not it", () => {
    expect(BRIDGE_POSTGRES_CHILD_FILE_VARIABLE).toBe(URI_PATH);
  });

  it("PLATFORM-MODE-CONTAINER-HAS-NO-ADMIN: only the URI path set: the child gets that path as-is, nothing is provisioned, and no admin or key variable is read or passed", async () => {
    const root = scratch(), file = platformFile(root), { helper, trace } = tracingHelper(root), agent = path.join(root, "agent"), seen = path.join(root, "env.json");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(agent);
    const environment = { PATH: process.env.PATH ?? "", [URI_PATH]: file, [BRIDGE_POSTGRES_PYTHON_VARIABLE]: helper };
    const started = await startBridgeProcess({
      command: { argv: [process.execPath, "-e", `const e=process.env; require("fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify({names:Object.keys(e).sort(), uri:e.OMEGA_BRIDGE_POSTGRES_URI_PATH}))`], cwd: agent, env: [] },
      root, dataDir: path.join(root, "data"), environment, output: () => undefined
    });
    await started.exited;
    const child = JSON.parse(readFileSync(seen, "utf8")) as { names: string[]; uri: string };
    expect(child.uri).toBe(file);
    expect(child.names.filter((name) => /ADMIN|KEY_PATH|PLATFORM_PROVISIONED/.test(name))).toEqual([]);
    expect(exists(trace)).toBe(false);
    expect(readFileSync(file, "utf8")).toContain("role-p");
    expect(await provisionBridgePostgres({ environment, dataDir: path.join(root, "data"), cwd: root }).then((value) => value?.file)).toBe(file);
    expect(await eraseBridgePostgres({ environment, dataDir: path.join(root, "data"), cwd: root })).toBe(false);
    expect(exists(trace)).toBe(false);
  });

  it("PLATFORM-MODE-CLEANUP-NEVER-REMOVES-THE-PLATFORMS-FILE: the platform owns the URI file; the host's cleanup leaves it", async () => {
    const root = scratch(), file = platformFile(root);
    const child = await provisionBridgePostgres({ environment: { [URI_PATH]: file }, dataDir: path.join(root, "data"), cwd: root });
    child!.cleanup();
    expect(exists(file)).toBe(true);
  });

  it("PLATFORM-MODE-URI-PATH-IS-CHECKED: a symlink, a wrong mode or an oversize file is the fixed refusal", async () => {
    const root = scratch(), file = platformFile(root);
    const refuse = async (target: string): Promise<string> => { try { await provisionBridgePostgres({ environment: { [URI_PATH]: target }, dataDir: path.join(root, "data"), cwd: root }); return "no refusal"; } catch (error) { return (error as Error).message; } };
    const { symlinkSync } = await import("node:fs");
    const link = path.join(root, "link");
    symlinkSync(file, link);
    expect(await refuse(link)).toBe(REFUSED);
    chmodSync(file, 0o644);
    expect(await refuse(file)).toBe(REFUSED);
    chmodSync(file, 0o600);
    writeFileSync(file, "x".repeat(4097), { mode: 0o600 });
    expect(await refuse(file)).toBe(REFUSED);
  });

  it("PLATFORM-MARKER-REJECTS-ADMIN-IN-A-CONTAINER: the admin variables plus OMEGA_BRIDGE_PLATFORM_PROVISIONED=1 is refused for provision and erase", async () => {
    const root = scratch(), file = platformFile(root), { helper, trace } = tracingHelper(root);
    const admin = path.join(root, "admin.uri"), key = path.join(root, "key");
    writeFileSync(admin, "postgresql://admin:ADMIN-SECRET@127.0.0.1:1/postgres", { mode: 0o600 });
    writeFileSync(key, "k".repeat(40), { mode: 0o600 });
    const environment = { PATH: process.env.PATH ?? "", [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: admin, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: key, [URI_PATH]: file,
      [BRIDGE_POSTGRES_PYTHON_VARIABLE]: helper, [BRIDGE_PLATFORM_PROVISIONED_VARIABLE]: "1" };
    for (const attempt of [() => provisionBridgePostgres({ environment, dataDir: path.join(root, "data"), cwd: root }), () => eraseBridgePostgres({ environment, dataDir: path.join(root, "data"), cwd: root })]) {
      await expect(attempt()).rejects.toThrow(new RegExp(`^${REFUSED}$`));
    }
    expect(exists(trace)).toBe(false);
    // Without the marker the admin variables keep working as before (a self-hosted operator).
    const { [BRIDGE_PLATFORM_PROVISIONED_VARIABLE]: _marker, ...selfHosted } = environment;
    void _marker;
    expect(await provisionBridgePostgres({ environment: selfHosted, dataDir: path.join(root, "data"), cwd: root }).then(() => "provisioned", () => "refused")).toBe("provisioned");
  });

  it("OLD-CHILD-NAME-IS-IGNORED: POSTGRES_URI_FILE in the host environment is not a hand-off and is never passed on", async () => {
    const root = scratch(), file = platformFile(root);
    expect(await provisionBridgePostgres({ environment: { POSTGRES_URI_FILE: file }, dataDir: path.join(root, "data"), cwd: root })).toBeUndefined();
  });
});
