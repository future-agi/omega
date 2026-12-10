import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { getMcpSecret, mcpSecretsPath, setMcpSecret } from "./mcp-secrets.js";
import { loadMcpTokens, mcpTokenStorePath, setMcpToken } from "./mcp-token-store.js";

// The node:fs import boundary is the fault seam. Keep the real filesystem for all
// other operations, including leak checks; never include a fixture in diagnostics.
const probe = vi.hoisted(() => ({
  fault: false,
  faultHits: 0,
  needle: "",
  privateAtWrite: [] as boolean[]
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const inject = <T extends (...args: never[]) => unknown>(name: string, operation: T): T =>
    new Proxy(operation, {
      apply(target, receiver, args) {
        if (probe.fault && ["chmodSync", "fchmodSync", "fstatSync"].includes(name)) {
          probe.faultHits += 1;
          throw Object.assign(new Error("SW-INJECTED"), { code: "EACCES" });
        }
        return Reflect.apply(target, receiver, args);
      }
    });
  const observe = <T extends (...args: never[]) => unknown>(operation: T): T =>
    new Proxy(operation, {
      apply(target, receiver, args) {
        const [file, content, options] = args;
        if (probe.needle.length > 0 && String(content).includes(probe.needle)) {
          // A descriptor exposes the actual inode before bytes are written. For
          // path-based creation, only a missing file with explicit 0600 is safe.
          let privateBeforeWrite = false;
          if (typeof file === "number") {
            privateBeforeWrite = (actual.fstatSync(file).mode & 0o777) === 0o600;
          } else if (actual.existsSync(file)) {
            privateBeforeWrite = (actual.statSync(file).mode & 0o777) === 0o600;
          } else {
            privateBeforeWrite = typeof options === "object" && options !== null && options.mode === 0o600;
          }
          probe.privateAtWrite.push(privateBeforeWrite);
        }
        return Reflect.apply(target, receiver, args);
      }
    });
  return {
    ...actual,
    chmodSync: inject("chmodSync", actual.chmodSync),
    fchmodSync: inject("fchmodSync", actual.fchmodSync),
    fstatSync: inject("fstatSync", actual.fstatSync),
    writeFileSync: observe(actual.writeFileSync),
    writeSync: observe(actual.writeSync)
  };
});

function caught(operation: () => void): unknown {
  try { operation(); return undefined; } catch (error) { return error; }
}

function typedFailure(error: unknown): boolean {
  return error instanceof Error && "code" in error && typeof error.code === "string" && error.code.length > 0;
}

const stores = [
  {
    id: "SW-S",
    file: mcpSecretsPath,
    save: (value: string, env: NodeJS.ProcessEnv) => setMcpSecret("CASE_VALUE", value, env),
    load: (env: NodeJS.ProcessEnv) => getMcpSecret("CASE_VALUE", env)
  },
  {
    id: "SW-T",
    file: mcpTokenStorePath,
    save: (value: string, env: NodeJS.ProcessEnv) => setMcpToken({
      server: "case-server",
      accessToken: new RedactedSecret(value, "case-value"),
      tokenUrl: "http://127.0.0.1/token",
      clientId: "case-client",
      updatedAt: new Date(0).toISOString(),
      source: "login"
    }, env),
    load: (env: NodeJS.ProcessEnv) => loadMcpTokens(env).get("case-server")?.accessToken.reveal()
  }
] as const;

for (const store of stores) {
  describe(store.id, () => {
    let root: string;
    let home: string;
    let env: NodeJS.ProcessEnv;
    let needle: string;
    let file: string;
    const openFiles: number[] = [];

    beforeEach(() => {
      probe.fault = false;
      probe.faultHits = 0;
      probe.privateAtWrite = [];
      root = fs.mkdtempSync(path.join(tmpdir(), "omega-mcp-sw-"));
      home = path.join(root, "home");
      fs.mkdirSync(home, { mode: 0o700 });
      env = { OMEGA_HOME: home };
      needle = ["fixture", randomUUID(), randomUUID()].join("-");
      probe.needle = needle;
      file = store.file(env);
    });

    afterEach(() => {
      probe.fault = false;
      probe.needle = "";
      for (const fd of openFiles.splice(0)) fs.closeSync(fd);
      fs.rmSync(root, { recursive: true, force: true });
    });

    function hold(filePath: string): number {
      const fd = fs.openSync(filePath, "r");
      openFiles.push(fd);
      return fd;
    }

    const contains = (filePath: string | number): boolean => fs.readFileSync(filePath, "utf8").includes(needle);
    const noStoredNeedle = (): boolean => fs.readdirSync(home).every((name) => {
      const entry = path.join(home, name);
      return !fs.lstatSync(entry).isFile() || !contains(entry);
    });
    const privateWrites = (): boolean => probe.privateAtWrite.length > 0 && probe.privateAtWrite.every(Boolean);

    it.skipIf(process.platform === "win32")(`${store.id}-A1`, () => {
      const target = path.join(root, "target");
      fs.writeFileSync(target, "{}", { mode: 0o600 });
      const original = fs.statSync(target);
      fs.symlinkSync(target, file);
      const error = caught(() => store.save(needle, env));
      expect.soft(error instanceof Error, "SW-A refusal").toBe(true);
      expect.soft(!contains(target), "SW-A target unchanged").toBe(true);
      expect.soft(fs.lstatSync(file).isSymbolicLink(), "SW-A link retained").toBe(true);
      expect(fs.statSync(target).ino === original.ino, "SW-A target inode retained").toBe(true);
    });

    it.skipIf(process.platform === "win32")(`${store.id}-B1`, async () => {
      const { PrivateFileUnsafePathError } = await import("./private-file-write.js");
      fs.writeFileSync(file, "{}", { mode: 0o644 });
      fs.chmodSync(file, 0o644); // Do not let the runner's umask hide the loose inode.
      const oldFd = hold(file); // Keep it alive: inode reuse cannot create a false verdict.
      const original = fs.fstatSync(oldFd);
      const error = caught(() => store.save(needle, env));
      const final = fs.statSync(file);
      expect.soft(error instanceof PrivateFileUnsafePathError && error.code === "PRIVATE_FILE_UNSAFE_PATH",
        "SW-B1: typed unsafe-input refusal").toBe(true);
      expect.soft(final.dev === original.dev && final.ino === original.ino, "SW-B1: original inode retained").toBe(true);
      expect.soft(final.mode === original.mode && (final.mode & 0o777) === 0o644, "SW-B1: unsafe mode unchanged").toBe(true);
      expect.soft(probe.privateAtWrite.length === 0, "SW-B1: no credential write attempted").toBe(true);
      const oldBytes = fs.readFileSync(oldFd, "utf8");
      expect.soft(!oldBytes.includes(needle) && oldBytes === "{}", "SW-B1: old inode bytes unchanged").toBe(true);
      expect(fs.readFileSync(file, "utf8") === "{}" && !contains(file), "SW-B1: final bytes unchanged").toBe(true);
    });

    for (const kind of ["file", "symlink"] as const) {
      it.skipIf(process.platform === "win32")(`${store.id}-C-${kind}`, () => {
        const planted = `${file}.tmp-${process.pid.toString(36)}`;
        const target = kind === "file" ? planted : path.join(root, "planted-target");
        fs.writeFileSync(target, "{}", { mode: 0o644 });
        fs.chmodSync(target, 0o644);
        const oldFd = hold(target);
        const original = fs.fstatSync(oldFd);
        if (kind === "symlink") fs.symlinkSync(target, planted);
        const error = caught(() => store.save(needle, env));
        expect.soft(error === undefined || typedFailure(error), "SW-C typed refusal or fresh write").toBe(true);
        expect.soft(!contains(oldFd), "SW-C planted inode has no fixture").toBe(true);
        expect.soft((fs.fstatSync(oldFd).mode & 0o777) === 0o644, "SW-C planted inode not modified").toBe(true);
        expect.soft(fs.existsSync(planted), "SW-C planted entry not consumed").toBe(true);
        if (kind === "symlink") {
          expect.soft(!contains(target), "SW-C link target has no fixture").toBe(true);
        }
        if (error === undefined) {
          const final = fs.statSync(file);
          expect.soft(final.dev !== original.dev || final.ino !== original.ino, "SW-C distinct final inode").toBe(true);
          expect.soft(privateWrites(), "SW-C private before bytes").toBe(true);
          expect(store.load(env) === needle, "SW-C fresh write round trip").toBe(true);
        }
      });
    }

    it.skipIf(process.platform === "win32")(`${store.id}-D1`, () => {
      // Fail whichever permission-validation primitive the writer chooses. This
      // covers chmod/fchmod/fstat at the imported fs seam without requiring a
      // secure implementation to call all three redundant primitives.
      probe.fault = true;
      const error = caught(() => store.save(needle, env));
      probe.fault = false;
      expect.soft(probe.faultHits > 0, "SW-D validation exercised").toBe(true);
      expect.soft(typedFailure(error), "SW-D typed failure").toBe(true);
      expect(noStoredNeedle(), "SW-D no stored fixture after failure").toBe(true);
    });

    it.skipIf(process.platform === "win32")(`${store.id}-E1`, () => {
      fs.chmodSync(home, 0o755);
      if (store.id === "SW-S") {
        // MAIN-RULING-MCP-SECRET-DIR-SW-S-E1-r1: the secrets store tightens an owned, real 0755
        // connect home to 0700 (as connect/store.ts does) and the save succeeds. SW-T-E1 still refuses.
        store.save(needle, env);
        expect.soft(fs.statSync(home).mode & 0o7777, "SW-S-E1 owned loose home repaired to 0700").toBe(0o700);
        expect.soft(fs.statSync(file).mode & 0o7777, "SW-S-E1 stored file is owner-only").toBe(0o600);
        expect(store.load(env), "SW-S-E1 save succeeded after repair").toBe(needle);
        return;
      }
      const error = caught(() => store.save(needle, env));
      expect.soft(error instanceof Error, "SW-E1 refusal").toBe(true);
      expect(noStoredNeedle(), "SW-E1 no fixture in loose directory").toBe(true);
    });

    it.skipIf(process.platform === "win32")(`${store.id}-E2`, () => {
      const target = path.join(root, "linked-home");
      fs.mkdirSync(target, { mode: 0o700 });
      fs.rmdirSync(home);
      fs.symlinkSync(target, home);
      const error = caught(() => store.save(needle, env));
      expect.soft(error instanceof Error, "SW-E2 refusal").toBe(true);
      expect.soft(noStoredNeedle(), "SW-E2 no fixture through parent link").toBe(true);
      expect(fs.lstatSync(home).isSymbolicLink(), "SW-E2 parent link retained").toBe(true);
    });

    it.skipIf(process.platform === "win32")(`${store.id}-F1`, () => {
      expect(store.load(env) === undefined, "SW-F initially empty").toBe(true);
      const firstError = caught(() => store.save(needle, env));
      expect(firstError === undefined, "SW-F save succeeds").toBe(true);
      expect(store.load(env) === needle, "SW-F load round trip").toBe(true);
      const replacement = ["fixture", randomUUID(), randomUUID()].join("-");
      const secondError = caught(() => store.save(replacement, env));
      expect(secondError === undefined, "SW-F replacement succeeds").toBe(true);
      expect(store.load(env) === replacement, "SW-F replacement round trip").toBe(true);
    });
  });
}
