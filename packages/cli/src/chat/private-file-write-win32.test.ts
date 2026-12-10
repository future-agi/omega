import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { mcpSecretsPath, setMcpSecret } from "./mcp-secrets.js";
import { mcpTokenStorePath, setMcpToken } from "./mcp-token-store.js";
import * as privateWriter from "./private-file-write.js";

const realPlatform = process.platform;
const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
const helperMessage = "saving this file isn't supported on Windows in this release";
const storeMessage = "saving this credential isn't supported on Windows in this release";
const unsupportedCode = "PRIVATE_WRITE_UNSUPPORTED_PLATFORM";
const probe = vi.hoisted(() => ({
  observe: false, effects: 0, moveParent: "", movedParent: "", moveHits: 0,
  bytesBeforeMove: false, needle: "", replaceStage: "", movedStage: "", replacement: "", stageHits: 0
}));

// Reuse the existing node:fs import-boundary seam; all operations still use real
// files. The late rename injects a namespace failure, never a successful write path.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const wrap = <T extends (...args: never[]) => unknown>(name: string, operation: T): T =>
    new Proxy(operation, {
      apply(target, receiver, args) {
        if (probe.observe) probe.effects += 1;
        const result = Reflect.apply(target, receiver, args);
        if (name === "writeFileSync" && typeof args[0] === "number" && probe.replaceStage) {
          const parent = probe.replaceStage;
          probe.replaceStage = "";
          const entry = actual.readdirSync(parent).find((name) => name.startsWith(".private-"));
          if (entry === undefined) throw new Error("W-INJECTED");
          const staged = path.join(parent, entry);
          actual.renameSync(staged, probe.movedStage);
          actual.writeFileSync(staged, probe.replacement, { mode: 0o600 });
          probe.stageHits += 1;
          throw new Error("W-INJECTED");
        }
        if (name === "writeFileSync" && typeof args[0] === "number" && probe.moveParent) {
          const parent = probe.moveParent;
          probe.moveParent = "";
          // Confirm real staging bytes exist BEFORE changing the parent's name.
          probe.bytesBeforeMove = actual.fstatSync(args[0]).size > 0 &&
            actual.readdirSync(parent).some((entry) => {
              const file = path.join(parent, entry);
              return actual.lstatSync(file).isFile() && actual.readFileSync(file, "utf8").includes(probe.needle);
            });
          actual.renameSync(parent, probe.movedParent);
          actual.mkdirSync(parent, { mode: 0o700 });
          probe.moveHits += 1;
        }
        return result;
      }
    });
  return {
    ...actual,
    mkdirSync: wrap("mkdirSync", actual.mkdirSync),
    openSync: wrap("openSync", actual.openSync),
    fchmodSync: wrap("fchmodSync", actual.fchmodSync),
    writeFileSync: wrap("writeFileSync", actual.writeFileSync),
    fsyncSync: wrap("fsyncSync", actual.fsyncSync),
    renameSync: wrap("renameSync", actual.renameSync),
    unlinkSync: wrap("unlinkSync", actual.unlinkSync)
  };
});

function caught(operation: () => void): unknown {
  probe.observe = true;
  try { operation(); return undefined; } catch (error) { return error; }
  finally { probe.observe = false; }
}

function unsupported(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === unsupportedCode;
}

function helperRefusal(error: unknown): boolean {
  // Namespace lookup keeps this RED spec typecheckable before the export exists.
  const constructor: unknown = Reflect.get(privateWriter, "PrivateFileUnsupportedPlatformError");
  return typeof constructor === "function" && error instanceof constructor &&
    error instanceof privateWriter.PrivateFileWriteError && unsupported(error);
}

function filesUnder(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).flatMap((name) => {
    const entry = path.join(directory, name);
    const info = fs.lstatSync(entry);
    return info.isDirectory() ? filesUnder(entry) : [entry];
  });
}

const stores = [
  { file: mcpSecretsPath, save: (value: string, name: string, env: NodeJS.ProcessEnv) => setMcpSecret(name, value, env) },
  { file: mcpTokenStorePath, save: (value: string, name: string, env: NodeJS.ProcessEnv) => setMcpToken({
    server: name, accessToken: new RedactedSecret(value, "case-value"),
    tokenUrl: "http://127.0.0.1/token", clientId: "case-client",
    updatedAt: new Date(0).toISOString(), source: "login"
  }, env) }
] as const;

describe("W", () => {
  let root: string;
  let needle: string;
  let key: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), "omega-private-win-"));
    needle = ["fixture", randomUUID(), randomUUID()].join("-");
    key = ["case", randomUUID()].join("-");
    Object.assign(probe, { observe: false, effects: 0, moveParent: "", movedParent: "",
      moveHits: 0, bytesBeforeMove: false, needle, replaceStage: "", movedStage: "", replacement: "", stageHits: 0 });
  });
  afterEach(() => {
    // Restore the actual descriptor, including all flags, even after assertion failure.
    Object.defineProperty(process, "platform", platformDescriptor);
    probe.observe = false;
    probe.moveParent = "";
    probe.replaceStage = "";
    probe.replacement = "";
    probe.needle = "";
    fs.rmSync(root, { recursive: true, force: true });
  });
  const stubWindows = (): void => { Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" }); };
  const noNeedle = (directory: string): boolean => filesUnder(directory).every((file) =>
    fs.lstatSync(file).isFile() && !fs.readFileSync(file, "utf8").includes(needle));

  it("W-1", () => {
    stubWindows();
    const absent = path.join(root, "absent");
    const absentFile = path.join(absent, "case.json");
    const firstError = caught(() => privateWriter.writePrivateFileAtomic(absentFile, needle));
    expect.soft(helperRefusal(firstError), "W-1: exported typed refusal").toBe(true);
    expect.soft(!fs.existsSync(absent), "W-1: absent parent remains absent").toBe(true);
    expect.soft(!fs.existsSync(absentFile), "W-1: absent final remains absent").toBe(true);
    expect.soft(fs.readdirSync(root).length === 0, "W-1: no entry created").toBe(true);
    expect.soft(probe.effects === 0, "W-1: no filesystem effects attempted").toBe(true);

    const existing = path.join(root, "existing");
    fs.mkdirSync(existing, { mode: 0o700 });
    const existingFile = path.join(existing, "case.json");
    probe.effects = 0;
    const secondError = caught(() => privateWriter.writePrivateFileAtomic(existingFile, needle));
    expect.soft(helperRefusal(secondError), "W-1: existing parent typed refusal").toBe(true);
    expect.soft(fs.readdirSync(existing).length === 0, "W-1: no staging or final entry").toBe(true);
    expect.soft(probe.effects === 0, "W-1: existing parent has no effects").toBe(true);

    const original = Buffer.from(["prior", randomUUID()].join("-"));
    fs.writeFileSync(existingFile, original, { mode: 0o600 });
    const mode = fs.statSync(existingFile).mode;
    probe.effects = 0;
    const thirdError = caught(() => privateWriter.writePrivateFileAtomic(existingFile, needle));
    expect.soft(helperRefusal(thirdError), "W-1: existing final typed refusal").toBe(true);
    expect.soft(fs.readFileSync(existingFile).equals(original), "W-1: prior bytes unchanged").toBe(true);
    expect.soft(fs.statSync(existingFile).mode === mode, "W-1: prior mode unchanged").toBe(true);
    expect.soft(fs.readdirSync(existing).length === 1, "W-1: no additional entries").toBe(true);
    expect.soft(probe.effects === 0, "W-1: prior final has no effects").toBe(true);
  });

  it("W-2", () => {
    stubWindows();
    let screenCalls = 0;
    const file = path.join(root, "absent", "case.json");
    const error = caught(() => privateWriter.writePrivateFileAtomic(file, needle, {
      screen() { screenCalls += 1; }
    }));
    expect.soft(helperRefusal(error), "W-2: exported typed refusal").toBe(true);
    expect.soft(screenCalls === 0, "W-2: screen never called").toBe(true);
    expect.soft(probe.effects === 0, "W-2: no filesystem effects attempted").toBe(true);
    expect.soft(fs.readdirSync(root).length === 0, "W-2: no entries created").toBe(true);
  });

  it("W-3", () => {
    stubWindows();
    for (const [index, store] of stores.entries()) {
      const home = path.join(root, `home-${index}`);
      const env = { OMEGA_HOME: home };
      const file = store.file(env);
      probe.effects = 0;
      const firstError = caught(() => store.save(needle, key, env));
      expect.soft(unsupported(firstError), "W-3: public save propagates typed refusal").toBe(true);
      expect.soft(!fs.existsSync(home), "W-3: absent home not created").toBe(true);
      expect.soft(!fs.existsSync(file), "W-3: store not created").toBe(true);
      expect.soft(noNeedle(home), "W-3: no saved needle in fresh home").toBe(true);
      expect.soft(probe.effects === 0, "W-3: fresh save has no effects").toBe(true);

      fs.mkdirSync(home, { recursive: true, mode: 0o700 });
      const original = Buffer.from("{}\n");
      fs.writeFileSync(file, original, { mode: 0o600 });
      const mode = fs.statSync(file).mode;
      const names = fs.readdirSync(home).sort().join("\n");
      probe.effects = 0;
      const secondError = caught(() => store.save(needle, key, env));
      expect.soft(unsupported(secondError), "W-3: existing store typed refusal").toBe(true);
      expect.soft(fs.readFileSync(file).equals(original), "W-3: existing bytes unchanged").toBe(true);
      expect.soft(fs.statSync(file).mode === mode, "W-3: existing mode unchanged").toBe(true);
      expect.soft(fs.readdirSync(home).sort().join("\n") === names, "W-3: existing entries unchanged").toBe(true);
      expect.soft(noNeedle(home), "W-3: no saved needle in existing home").toBe(true);
      expect.soft(probe.effects === 0, "W-3: existing save has no effects").toBe(true);
    }
  });

  it("W-4", () => {
    stubWindows();
    const home = path.join(root, "words");
    const env = { OMEGA_HOME: home };
    const file = path.join(home, "case.json");
    const helperError = caught(() => privateWriter.writePrivateFileAtomic(file, needle));
    const attempts = [
      { error: helperError, expected: helperMessage, file },
      ...stores.map((store) => ({ error: caught(() => store.save(needle, key, env)), expected: storeMessage, file: store.file(env) }))
    ];
    for (const attempt of attempts) {
      const message = attempt.error instanceof Error ? attempt.error.message : "";
      const exposed = attempt.error instanceof Error ? String(attempt.error) : "";
      expect.soft(unsupported(attempt.error), "W-4: diagnostic is a typed refusal").toBe(true);
      expect.soft(message === attempt.expected, "W-4: exact proposed diagnostic").toBe(true);
      expect.soft([root, home, attempt.file, path.basename(attempt.file), key, needle]
        .every((value) => !exposed.includes(value)), "W-4: diagnostic has no fixture data").toBe(true);
    }
  });

  it.skipIf(realPlatform === "win32")("W-5", () => {
    const parent = path.join(root, "original");
    const moved = path.join(root, "renamed");
    fs.mkdirSync(parent, { mode: 0o700 });
    probe.moveParent = parent;
    probe.movedParent = moved;
    const error = caught(() => privateWriter.writePrivateFileAtomic(path.join(parent, "case.json"), needle));
    expect.soft(probe.moveHits === 1, "W-5: late rename exercised once").toBe(true);
    expect.soft(probe.bytesBeforeMove, "W-5: staging bytes precede rename").toBe(true);
    expect.soft(error instanceof privateWriter.PrivateFileWriteError, "W-5: typed abort").toBe(true);
    expect.soft(noNeedle(parent) && noNeedle(moved), "W-5: no retained needle in either parent").toBe(true);
    expect.soft(filesUnder(root).every((file) => fs.lstatSync(file).isFile() && fs.statSync(file).size === 0),
      "W-5: any remaining file is empty").toBe(true);
  });

  it.skipIf(realPlatform === "win32")("W-6", () => {
    const parent = path.join(root, "original");
    fs.mkdirSync(parent, { mode: 0o700 });
    const moved = path.join(parent, "retained");
    const replacement = ["decoy", randomUUID()].join("-");
    probe.replaceStage = parent;
    probe.movedStage = moved;
    probe.replacement = replacement;
    const error = caught(() => privateWriter.writePrivateFileAtomic(path.join(parent, "case.json"), needle));
    const entries = fs.readdirSync(parent);
    const decoy = entries.find((name) => name.startsWith(".private-"));
    expect.soft(probe.stageHits === 1, "W-6: staging replacement exercised").toBe(true);
    expect.soft(error instanceof privateWriter.PrivateFileWriteError, "W-6: typed abort").toBe(true);
    expect.soft(fs.existsSync(moved) && fs.statSync(moved).size === 0, "W-6: original staging inode erased").toBe(true);
    expect.soft(decoy !== undefined && fs.readFileSync(path.join(parent, decoy), "utf8") === replacement,
      "W-6: replacement entry untouched").toBe(true);
    expect.soft(noNeedle(parent), "W-6: no retained secret bytes").toBe(true);
  });
});
