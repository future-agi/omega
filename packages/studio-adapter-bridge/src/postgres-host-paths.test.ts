// The host's Postgres inputs are PATHS (*_PATH variable names): contents never enter any environment. Each path is opened with
// O_NOFOLLOW and checked by fstat (regular file, mode 0600, the effective uid's, within a size cap); any failure is one fixed
// refusal that echoes no value and no path. The old *_FILE names are not read, and there is no alias for them.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_KEY_PATH_VARIABLE, BRIDGE_POSTGRES_PYTHON_VARIABLE, checkBridgeSecretPath, eraseBridgePostgres, provisionBridgePostgres
} from "./postgres-host.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const scratch = (): string => { const root = mkdtempSync(path.join(tmpdir(), "bridge-pg-paths-")); roots.push(root); return root; };
const ADMIN_SECRET = "postgresql://admin:ADMIN-SECRET-PASSWORD-1234@127.0.0.1:1/postgres", KEY_SECRET = "K".repeat(40);
const REFUSED = "bridge postgres configuration refused";

function inputs(root: string): { admin: string; key: string; environment: Record<string, string> } {
  const admin = path.join(root, "admin.uri"), key = path.join(root, "key"), helper = path.join(root, "helper.sh"), trace = path.join(root, "trace");
  writeFileSync(admin, ADMIN_SECRET, { mode: 0o600 });
  writeFileSync(key, KEY_SECRET, { mode: 0o600 });
  // A stand-in helper: records its environment and arguments, writes a 0600 URI file for `provision`, and answers ok.
  writeFileSync(helper, `#!/bin/sh\nenv > "${trace}.env"\nprintf '%s\\n' "$@" > "${trace}.args"\nwhile [ $# -gt 0 ]; do if [ "$1" = --uri-out ]; then printf 'postgresql://role-x@127.0.0.1:1/db' > "$2"; chmod 600 "$2"; fi; shift; done\necho '{"ok":true}'\n`, { mode: 0o700 });
  return { admin, key, environment: { [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: admin, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: key, [BRIDGE_POSTGRES_PYTHON_VARIABLE]: helper, PATH: process.env.PATH ?? "" } };
}
const message = async (attempt: Promise<unknown>): Promise<string> => { try { await attempt; return "no refusal"; } catch (error) { return (error as Error).message; } };

describe("PATH: the host inputs are *_PATH names and are checked before use", () => {
  it("PATH-OLD-FILE-NAMES-IGNORED: only OMEGA_BRIDGE_POSTGRES_ADMIN_URI_FILE and _KEY_FILE set means provisioning is not configured", async () => {
    const root = scratch(), { admin, key, environment } = inputs(root);
    const old = { PATH: environment.PATH, OMEGA_BRIDGE_POSTGRES_ADMIN_URI_FILE: admin, OMEGA_BRIDGE_POSTGRES_KEY_FILE: key, [BRIDGE_POSTGRES_PYTHON_VARIABLE]: environment[BRIDGE_POSTGRES_PYTHON_VARIABLE]! };
    expect(await provisionBridgePostgres({ environment: old, dataDir: path.join(root, "data"), cwd: root })).toBeUndefined();
    expect(await eraseBridgePostgres({ environment: old, dataDir: path.join(root, "data"), cwd: root })).toBe(false);
  });

  it("PATH-VARIABLE-NAMES-ARE-PATH-NAMES: the exported names are the *_PATH ones, and no *_FILE alias is exported", async () => {
    expect(BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE).toBe("OMEGA_BRIDGE_POSTGRES_ADMIN_URI_PATH");
    expect(BRIDGE_POSTGRES_KEY_PATH_VARIABLE).toBe("OMEGA_BRIDGE_POSTGRES_KEY_PATH");
    const exported = await import("./postgres-host.js");
    expect(Object.keys(exported).filter((name) => /ADMIN_FILE|KEY_FILE/.test(name))).toEqual([]);
  });

  it("PATH-SYMLINK-REFUSED: a symlinked admin or key path is refused with the fixed message, naming no path and no value", async () => {
    const root = scratch(), { admin, key, environment } = inputs(root);
    const link = path.join(root, "admin-link");
    symlinkSync(admin, link);
    const refused = await message(provisionBridgePostgres({ environment: { ...environment, [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: link }, dataDir: path.join(root, "data"), cwd: root }));
    expect(refused).toBe(REFUSED);
    const keyLink = path.join(root, "key-link");
    symlinkSync(key, keyLink);
    expect(await message(eraseBridgePostgres({ environment: { ...environment, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: keyLink }, dataDir: path.join(root, "data"), cwd: root }))).toBe(REFUSED);
  });

  it("PATH-WRONG-MODE-REFUSED: group- or world-readable input is refused", async () => {
    const root = scratch(), { admin, environment } = inputs(root);
    for (const mode of [0o640, 0o644, 0o400, 0o700]) {
      chmodSync(admin, mode);
      expect(await message(provisionBridgePostgres({ environment, dataDir: path.join(root, "data"), cwd: root }))).toBe(REFUSED);
    }
  });

  it("PATH-WRONG-OWNER-REFUSED: a file the effective uid does not own is refused (the owner check is exercised with another euid)", () => {
    const root = scratch(), { admin } = inputs(root);
    expect(() => checkBridgeSecretPath(admin, 4096, process.geteuid!())).not.toThrow();
    expect(() => checkBridgeSecretPath(admin, 4096, process.geteuid!() + 1)).toThrow(REFUSED);
  });

  it("PATH-OVERSIZE-REFUSED: a URI over 4096 bytes and a key over 1024 bytes are refused", async () => {
    const root = scratch(), { admin, key, environment } = inputs(root);
    writeFileSync(admin, "x".repeat(4097), { mode: 0o600 });
    expect(await message(provisionBridgePostgres({ environment, dataDir: path.join(root, "data"), cwd: root }))).toBe(REFUSED);
    writeFileSync(admin, ADMIN_SECRET, { mode: 0o600 });
    writeFileSync(key, "k".repeat(1025), { mode: 0o600 });
    expect(await message(provisionBridgePostgres({ environment, dataDir: path.join(root, "data"), cwd: root }))).toBe(REFUSED);
  });

  it("PATH-NO-PROCESS-ENV-HOLDS-CONTENTS: the helper receives paths, and neither contents nor the paths' values are in its environment", async () => {
    const root = scratch(), { admin, key, environment } = inputs(root);
    const child = await provisionBridgePostgres({ environment, dataDir: path.join(root, "data"), cwd: root });
    expect(child).toBeDefined();
    const trace = path.join(root, "trace");
    const env = readFileSync(`${trace}.env`, "utf8");
    expect(env).not.toContain(ADMIN_SECRET);
    expect(env).not.toContain("ADMIN-SECRET-PASSWORD");
    expect(env).not.toContain(KEY_SECRET);
    // The helper reads the two PATHS from its environment (never argv values); contents are in no environment.
    expect(env).toContain(`${BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE}=${admin}`);
    expect(env).toContain(`${BRIDGE_POSTGRES_KEY_PATH_VARIABLE}=${key}`);
    const args = readFileSync(`${trace}.args`, "utf8");
    expect(args).not.toContain(admin);
    expect(args).not.toContain(key);
    expect(args).toContain("--deployment");
    expect(args).toContain("--uri-out");
    expect(args).not.toContain("ADMIN-SECRET-PASSWORD");
    expect(existsSync(child!.file)).toBe(true);
    child!.cleanup();
  });
});

const PACKAGE = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
/** postgres-host.ts and postgres-provision.ts as plain JavaScript in a scratch directory of this package, and a script that runs one provision on the Python route. */
function hostInChild(root: string): string {
  const ts = createRequire(import.meta.url)("typescript") as typeof import("typescript");
  for (const name of ["postgres-host", "postgres-provision"]) {
    const source = readFileSync(path.join(PACKAGE, "src", `${name}.ts`), "utf8");
    writeFileSync(path.join(root, `${name}.js`), ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText);
  }
  writeFileSync(path.join(root, "run.mjs"), `import { provisionBridgePostgres } from "./postgres-host.js";
const input = JSON.parse(process.argv[2]);
try { await provisionBridgePostgres(input); process.stdout.write(JSON.stringify({ ok: true })); }
catch (error) { process.stdout.write(JSON.stringify({ ok: false, message: error.message })); }
`);
  return path.join(root, "run.mjs");
}
function runHostChild(script: string, input: object, timeoutMs: number): Promise<{ timedOut: boolean; answer: { ok?: boolean; message?: string } | undefined }> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [script, JSON.stringify(input)], { env: { PATH: process.env.PATH ?? "" }, stdio: ["ignore", "pipe", "ignore"] });
    let out = "", timedOut = false;
    child.stdout.on("data", chunk => { out += String(chunk); });
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.on("close", () => { clearTimeout(timer); resolve({ timedOut, answer: out === "" ? undefined : JSON.parse(out) as { ok?: boolean; message?: string } }); });
  });
}

describe("PATH-FIFO: a FIFO at an input path does not block the open", () => {
  it("PATH-FIFO-REFUSED-PROMPTLY: a FIFO at the admin or key path is refused promptly on the Python route, and the helper does not run", async () => {
    const root = mkdtempSync(path.join(PACKAGE, ".omega-pg-fifo-"));
    roots.push(root);
    const { admin, key, environment } = inputs(root);
    const script = hostInChild(root);
    const fifo = path.join(root, "pipe.secret");
    execFileSync("mkfifo", ["-m", "0600", fifo]);
    for (const [label, name] of [["admin", BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE], ["key", BRIDGE_POSTGRES_KEY_PATH_VARIABLE]] as const) {
      const run = await runHostChild(script, { environment: { ...environment, [name]: fifo }, dataDir: path.join(root, "data"), cwd: root }, 8_000);
      expect(run.timedOut, `${label}: the open returned`).toBe(false);
      expect(run.answer?.message, label).toBe(REFUSED);
      expect(existsSync(path.join(root, "trace.env")), `${label}: the helper did not run`).toBe(false);
    }
    expect([admin, key].every(existsSync)).toBe(true);
  }, 60_000);
});

const PYTHON = process.env.OMEGA_BRIDGE_TEST_PYTHON ?? path.join(process.env.HOME ?? "", "py312", "bin", "python");
const CLI = new URL("../../../sdks/python/omega_bridge/provision_cli.py", import.meta.url).pathname;
describe.skipIf(!existsSync(PYTHON))("PATH-CLI: the helper applies the same checks and exits 3 with a fixed word", () => {
  const run = (admin: string, key: string, root: string) => spawnSync(PYTHON, ["-I", "-B", CLI, "erase", "--deployment", path.join(root, "d")], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: admin, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: key } });
  it("PATH-CLI-REFUSES-SYMLINK-MODE-OVERSIZE-WITH-EXIT-3-AND-NO-VALUE", () => {
    const root = scratch(), { admin, key } = inputs(root);
    const link = path.join(root, "admin-link");
    symlinkSync(admin, link);
    const cases: Array<() => ReturnType<typeof run>> = [
      () => run(link, key, root),
      () => { chmodSync(admin, 0o644); return run(admin, key, root); },
      () => { chmodSync(admin, 0o600); writeFileSync(key, "k".repeat(1025), { mode: 0o600 }); return run(admin, key, root); },
      () => { writeFileSync(key, KEY_SECRET, { mode: 0o600 }); writeFileSync(admin, "x".repeat(4097), { mode: 0o600 }); return run(admin, key, root); }
    ];
    for (const attempt of cases) {
      const done = attempt();
      expect(done.status).toBe(3);
      expect(JSON.parse(done.stdout.trim())).toEqual({ ok: false, verb: "erase", code: "config" });
      expect(done.stdout + done.stderr).not.toContain("ADMIN-SECRET-PASSWORD");
      expect(done.stdout + done.stderr).not.toContain(root);
    }
  });
});
