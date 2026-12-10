// The helper route (no per-deployment child ids): the Postgres provisioning helper runs under the interpreter the host names. When that
// interpreter lacks psycopg the answer is one fixed error, and the helper imports nothing from a user-site directory or PYTHONPATH (argv
// carries -I -B). Under Layout H (child ids that differ from the host's) serve never provisions: the platform does, before the start, and
// serve refuses the admin URI path and key path variables with one fixed message and starts no helper.
// Real interpreter, real helper.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BRIDGE_CHILD_GID_VARIABLE, BRIDGE_CHILD_UID_VARIABLE, BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_KEY_PATH_VARIABLE, BRIDGE_POSTGRES_PYTHON_VARIABLE,
  eraseBridgePostgres, provisionBridgePostgres
} from "./postgres-host.js";

const cwd = process.cwd();
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const LACKS = "bridge postgres helper interpreter lacks psycopg";
const LAYOUT_H_REFUSED = "bridge postgres provisioning refused under Layout H";
const LAYOUT_H_REFUSED_LINE = "Layout H refused the bridge postgres provisioning: the platform provisions the deployment database before the start\n";
const SYSTEM_SEARCH = ["/usr/local/bin", "/usr/bin", "/bin"];
const realHelper = path.join(cwd, "..", "..", "sdks", "python", "omega_bridge", "provision_cli.py");
const uid = process.getuid!(), gid = process.getgid!();
const systemPython = SYSTEM_SEARCH.map((directory) => path.join(directory, "python3")).find((file) => existsSync(file));
// The cases need a system python3 without psycopg: a host that has it cannot show the answer.
const withoutPsycopg = systemPython !== undefined && spawnSync(systemPython, ["-I", "-c", "import psycopg"]).status !== 0;

function rig() {
  const root = mkdtempSync(path.join(cwd, ".omega-pg-psycopg-"));
  roots.push(root);
  chmodSync(root, 0o755);
  const project = path.join(root, "project");
  mkdirSync(project);
  const admin = path.join(root, "admin"), key = path.join(root, "key");
  for (const file of [admin, key]) writeFileSync(file, "x", { mode: 0o600 });
  // The helper route: no child ids, and the host names the system python3 (the project has no .venv).
  const base = { [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: admin, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: key, [BRIDGE_POSTGRES_PYTHON_VARIABLE]: systemPython! };
  const input = (environment: Record<string, string> = {}) => ({
    environment: { ...base, ...environment }, dataDir: path.join(root, "data"), cwd: project, helperPath: realHelper
  });
  // Layout H: child ids that differ from the host's, the same host-named python3, and a helper that leaves a marker if it ever runs.
  const marker = path.join(root, "helper-ran");
  const plantedHelper = path.join(root, "provision_cli.py");
  writeFileSync(plantedHelper, `open(${JSON.stringify(marker)}, "a").write("x")\n`);
  const layoutH = () => ({
    environment: { ...base, [BRIDGE_CHILD_UID_VARIABLE]: String(uid + 1), [BRIDGE_CHILD_GID_VARIABLE]: String(gid + 1) },
    dataDir: path.join(root, "data"), cwd: project, childOwner: { uid: uid + 1, gid: gid + 1 }, helperPath: plantedHelper
  });
  return { root, input, layoutH, marker };
}
const outcome = (promise: Promise<unknown>): Promise<string> => promise.then(() => "started", (error: unknown) => error instanceof Error ? error.message : String(error));

describe.skipIf(!withoutPsycopg)("the helper's interpreter lacks psycopg (helper route, no child ids)", () => {
  it("PG-HELPER-LACKS-PSYCOPG on the helper route, an interpreter without psycopg gives exactly the fixed message", async () => {
    const { root, input } = rig();
    const message = await outcome(provisionBridgePostgres(input()));
    expect(message).toBe(LACKS);
    expect(message).not.toContain(root);
    expect(message).not.toMatch(/Traceback|python3\.|\/usr\//);
  });

  it("PG-HELPER-ISOLATED-IMPORTS on the helper route, a psycopg planted in a user-site directory and in a PYTHONPATH directory is not imported", async () => {
    const { root, input } = rig();
    const home = path.join(root, "home"), pythonPath = path.join(root, "pythonpath");
    const userSite = path.join(home, ".local", "lib", `python3.${spawnSync(systemPython!, ["-c", "import sys;print(sys.version_info[1])"]).stdout.toString().trim()}`, "site-packages");
    const marker = path.join(root, "planted-ran");
    for (const directory of [userSite, pythonPath]) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(path.join(directory, "psycopg.py"), `open(${JSON.stringify(marker)}, "a").write("x")\nclass OperationalError(Exception):\n    pass\n`);
    }
    const message = await outcome(provisionBridgePostgres(input({ HOME: home, PYTHONPATH: pythonPath, PYTHONUSERBASE: path.join(home, ".local") })));
    expect(existsSync(marker)).toBe(false);
    expect(message).toBe(LACKS);
  });

  it("guard: on the helper route, a refusal other than the missing-psycopg code keeps its own text", async () => {
    const { root, input } = rig();
    // An admin file with the wrong mode is a config refusal, not a psycopg answer.
    chmodSync(path.join(root, "admin"), 0o644);
    const message = await outcome(provisionBridgePostgres(input()));
    expect(message).not.toBe(LACKS);
  });

  it("PG-LAYOUT-H-NO-HELPER under Layout H, a host python3 without psycopg starts no helper and the answer is the Layout H refusal", async () => {
    const { root, layoutH, marker } = rig();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let messages: string[];
    try {
      messages = [await outcome(provisionBridgePostgres(layoutH())), await outcome(eraseBridgePostgres(layoutH()))];
      expect(stderr.mock.calls.map((call) => String(call[0]))).toEqual(Array(2).fill(LAYOUT_H_REFUSED_LINE));
    } finally { stderr.mockRestore(); }
    expect(existsSync(marker)).toBe(false);
    for (const message of messages) {
      expect(message).not.toBe(LACKS);
      expect(message).toBe(LAYOUT_H_REFUSED);
      expect(message).not.toContain(root);
    }
    expect(existsSync(path.join(root, "data"))).toBe(false);
  });
});
