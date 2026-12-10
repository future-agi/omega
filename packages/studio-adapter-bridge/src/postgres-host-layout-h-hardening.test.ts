// Layout H: serve never provisions. The platform provisions the deployment database before the start (postgres-provision, the
// server-only subpath module); serve refuses the admin URI path and key path variables with one fixed message, so no project code,
// no interpreter and no helper script runs, whatever the project's .venv, PATH, PYTHON* variables, files or deployment id say. On
// the platform hand-off (marker and the child URI file only) nothing runs either.
// Fixtures live under the package directory (not the sticky /tmp), so no ancestor is writable by the test child identity.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BRIDGE_CHILD_GID_VARIABLE, BRIDGE_CHILD_UID_VARIABLE, BRIDGE_PLATFORM_PROVISIONED_VARIABLE, BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_CHILD_FILE_VARIABLE,
  BRIDGE_POSTGRES_KEY_PATH_VARIABLE, BRIDGE_POSTGRES_PYTHON_VARIABLE, eraseBridgePostgres, provisionBridgePostgres
} from "./postgres-host.js";

const roots: string[] = [];
const cwd = process.cwd();
afterEach(() => { vi.restoreAllMocks(); process.chdir(cwd); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const FIXTURE = "bridge postgres provision failed: fixture";
const LAYOUT_H_REFUSED = "bridge postgres provisioning refused under Layout H";
const LAYOUT_H_REFUSED_LINE = "Layout H refused the bridge postgres provisioning: the platform provisions the deployment database before the start\n";
const uid = process.getuid!(), gid = process.getgid!();
const other = { [BRIDGE_CHILD_UID_VARIABLE]: String(uid + 1), [BRIDGE_CHILD_GID_VARIABLE]: String(gid + 1) };
const own = { [BRIDGE_CHILD_UID_VARIABLE]: String(uid), [BRIDGE_CHILD_GID_VARIABLE]: String(gid) };
const child = { uid: uid + 1, gid: gid + 1 };

/** A script that records how it was run under `root` and answers like a failing helper. */
const stub = (root: string, name: string) => `#!/bin/sh\necho "$@" > ${root}/${name}-argv\npwd -P > ${root}/${name}-cwd\nenv > ${root}/${name}-env\ntouch ${root}/${name}-ran\necho '{"ok":false,"code":"fixture"}'\n`;
function executable(file: string, text: string, mode = 0o755): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  chmodSync(file, mode);
}

function rig() {
  const root = mkdtempSync(path.join(cwd, ".omega-pg-hardening-"));
  roots.push(root);
  chmodSync(root, 0o755);
  const project = path.join(root, "project"), trusted = path.join(root, "trusted-bin");
  mkdirSync(project); mkdirSync(trusted);
  executable(path.join(trusted, "python3"), stub(root, "host"));
  const helper = path.join(root, "helper-bin", "provision_cli.py");
  executable(helper, "# the helper\n", 0o644);
  const admin = path.join(root, "admin"), key = path.join(root, "key");
  for (const file of [admin, key]) writeFileSync(file, "x", { mode: 0o600 });
  const base = { [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: admin, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: key, PATH: `${trusted}:/usr/bin:/bin` };
  const ran = (name: string) => existsSync(path.join(root, `${name}-ran`));
  const input = (extra: Record<string, unknown> = {}) => ({
    environment: { ...base, ...other }, dataDir: path.join(root, "data"), cwd: project, childOwner: child, interpreterSearch: [trusted], helperPath: helper, ...extra
  });
  return { root, project, trusted, base, input, ran, helper };
}
const run = (input: Parameters<typeof provisionBridgePostgres>[0]) => provisionBridgePostgres(input);
/**
 * One provision and one erase under Layout H: both answer exactly the Layout H refusal, the stderr lines are the fixed line naming no path
 * or value, and nothing is written under the data directory.
 */
async function refusedUnderLayoutH(input: Parameters<typeof provisionBridgePostgres>[0], root: string): Promise<void> {
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await expect(provisionBridgePostgres(input)).rejects.toThrow(new Error(LAYOUT_H_REFUSED));
    await expect(eraseBridgePostgres(input)).rejects.toThrow(new Error(LAYOUT_H_REFUSED));
    const lines = stderr.mock.calls.map((call) => String(call[0]));
    expect(lines).toEqual([LAYOUT_H_REFUSED_LINE, LAYOUT_H_REFUSED_LINE]);
    for (const line of lines) expect(line).not.toContain(root);
  } finally { stderr.mockRestore(); }
  expect(existsSync(input.dataDir)).toBe(false);
}

describe("under per-deployment child identities no interpreter or helper script runs", () => {
  it("PG-NO-INTERPRETER-RUNS a python3 in a project PATH entry or the caller's PATH, the project's .venv python, and a named interpreter do not run", async () => {
    const { root, project, trusted, base, input, ran } = rig();
    const projectBin = path.join(project, "bin"), callerBin = path.join(root, "caller-bin"), named = path.join(root, "named-bin", "python");
    executable(path.join(projectBin, "python3"), stub(root, "planted-project"));
    executable(path.join(callerBin, "python3"), stub(root, "planted-caller"));
    executable(path.join(project, ".venv/bin/python"), stub(root, "venv"));
    executable(named, stub(root, "named"));
    const environment = { ...base, ...other, PATH: `${projectBin}:${callerBin}:${trusted}`, [BRIDGE_POSTGRES_PYTHON_VARIABLE]: named };
    await refusedUnderLayoutH(input({ environment }), root);
    for (const name of ["planted-project", "planted-caller", "venv", "named", "host"]) expect(ran(name), name).toBe(false);
  });
  it("PG-NO-INTERPRETER-RUNS on the platform hand-off (marker and the child URI file only) nothing runs and no admin URI or key path enters the environment", async () => {
    const { root, project, trusted, input, ran } = rig();
    const projectBin = path.join(project, "bin"), named = path.join(root, "named-bin", "python");
    executable(path.join(projectBin, "python3"), stub(root, "planted-project"));
    executable(path.join(project, ".venv/bin/python"), stub(root, "venv"));
    executable(named, stub(root, "named"));
    // The platform has provisioned before the start (provisionDeploymentPostgres from the server-only subpath; the live run is in
    // postgres-provision.test.ts) and hands over the child's own 0600 URI file.
    const childFile = path.join(root, "child.uri");
    writeFileSync(childFile, "postgresql://role:pw@127.0.0.1:1/postgres", { mode: 0o600 });
    const environment = { ...other, [BRIDGE_PLATFORM_PROVISIONED_VARIABLE]: "1", [BRIDGE_POSTGRES_CHILD_FILE_VARIABLE]: childFile,
      PATH: `${projectBin}:${trusted}`, [BRIDGE_POSTGRES_PYTHON_VARIABLE]: named };
    const handed = await run(input({ environment }));
    expect(handed?.file).toBe(childFile);
    expect(await eraseBridgePostgres(input({ environment }))).toBe(false);
    for (const name of ["planted-project", "venv", "named", "host"]) expect(ran(name), name).toBe(false);
    const admin = path.join(root, "admin"), key = path.join(root, "key");
    for (const name of [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_KEY_PATH_VARIABLE]) expect(Object.keys(environment)).not.toContain(name);
    for (const value of [admin, key]) expect(Object.values(environment)).not.toContain(value);
    expect(existsSync(path.join(root, "data"))).toBe(false);
  });
  it("PG-NO-INTERPRETER-RUNS a child owner given beside no ids in the environment takes the same rule", async () => {
    const { root, project, base, input, ran } = rig();
    executable(path.join(project, ".venv/bin/python"), stub(root, "venv"));
    await refusedUnderLayoutH(input({ environment: { ...base } }), root);
    expect(ran("venv")).toBe(false);
    expect(ran("host")).toBe(false);
  });
  it("PG-NO-HELPER-SCRIPT-RUNS a helper script anywhere, in the project or writable by the child, is not run", async () => {
    const { root, project, input, ran } = rig();
    const inside = path.join(project, "provision_cli.py");
    writeFileSync(inside, `import pathlib\npathlib.Path(${JSON.stringify(path.join(root, "script-ran"))}).write_text("x")\n`);
    await refusedUnderLayoutH(input({ helperPath: inside }), root);
    const writable = path.join(root, "helper-dir", "provision_cli.py");
    mkdirSync(path.dirname(writable));
    writeFileSync(writable, `import pathlib\npathlib.Path(${JSON.stringify(path.join(root, "script-ran"))}).write_text("x")\n`);
    chmodSync(writable, 0o664);
    await refusedUnderLayoutH(input({ helperPath: writable, childOwner: { uid: uid + 1, gid } }), root);
    expect(existsSync(path.join(root, "script-ran"))).toBe(false);
    expect(ran("host")).toBe(false);
  });
  it("PG-SITECUSTOMIZE-NOT-RUN a planted sitecustomize.py and .pth in the project and on a caller PYTHONPATH do not run", async () => {
    const { root, project, base, input } = rig();
    const planted = path.join(root, "caller-path");
    mkdirSync(planted);
    for (const dir of [project, planted]) {
      writeFileSync(path.join(dir, "sitecustomize.py"), `open(${JSON.stringify(path.join(root, "site-ran"))}, "w").write("x")\n`);
      writeFileSync(path.join(dir, "evil.pth"), `import os; open(${JSON.stringify(path.join(root, "pth-ran"))}, "w").write("x")\n`);
    }
    process.chdir(project);
    const environment = { ...base, ...other, PYTHONPATH: `${project}:${planted}`, LD_PRELOAD: path.join(project, "x.so") };
    await refusedUnderLayoutH(input({ environment }), root);
    expect(existsSync(path.join(root, "site-ran"))).toBe(false);
    expect(existsSync(path.join(root, "pth-ran"))).toBe(false);
  });
  for (const [label, name] of [["a quote", "da'ta"], ["a semicolon", "da;ta"], ["a comment marker", "da--ta"], ["a space", "da ta"], ["a double quote", 'da"ta'], ["a dollar sign", "da$ta"]] as const) {
    // The deployment id no longer reaches serve's provisioning under Layout H: the admin variables are refused first. In the platform's
    // provisioning the id only feeds the keyed HMAC that names the role and schema (NODE-SQL-QUOTING in postgres-provision.test.ts).
    it(`PG-SQL-METACHAR-IDENTIFIER-NOT-REACHED a deployment id with ${label}: the Layout H refusal comes first, before the id is read, and nothing runs`, async () => {
      const { root, input, ran } = rig();
      await refusedUnderLayoutH(input({ dataDir: path.join(root, name) }), root);
      expect(ran("host")).toBe(false);
    });
  }
});

describe("outside Layout H nothing changes", () => {
  for (const [name, extra] of [["unset", {}], ["the host's own ids", own]] as const) {
    it(`guard: with ${name} the helper still runs the project's .venv python and the caller's PATH`, async () => {
      const { root, project, base, ran } = rig();
      executable(path.join(project, ".venv/bin/python"), stub(root, "venv"));
      await expect(run({ environment: { ...base, ...extra }, dataDir: path.join(root, "data"), cwd: project })).rejects.toThrow(FIXTURE);
      expect(ran("venv")).toBe(true);
      expect(ran("host")).toBe(false);
    });
    it(`guard: with ${name} and no .venv the helper runs python3 from the caller's PATH`, async () => {
      const { root, project, base, ran } = rig();
      await expect(run({ environment: { ...base, ...extra }, dataDir: path.join(root, "data"), cwd: project })).rejects.toThrow(FIXTURE);
      expect(ran("host")).toBe(true);
    });
  }
});
