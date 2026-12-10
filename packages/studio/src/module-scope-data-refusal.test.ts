import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { importUserModule, ModuleScopeError, userModuleUrl } from "./module-scope.js";

const refusal = "omega refused to load an inline module; name a file or package instead.";
const markerBytes = "ki09-module-executed";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): { root: string; file: string; marker: string; source: string } {
  // Vitest must be able to load this file inside the workspace, not from os.tmpdir().
  const root = mkdtempSync(path.join(fileURLToPath(new URL("../", import.meta.url)), ".ki09-module-"));
  roots.push(root);
  const marker = path.join(root, "executed.txt");
  const source = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, ${JSON.stringify(markerBytes)});\nexport default 1;\n`;
  const file = path.join(root, "kit.mjs");
  writeFileSync(file, source);
  return { root, file, marker, source };
}

const cases = [
  ["lowercase", "data:", "percent"],
  ["uppercase", "DATA:", "percent"],
  ["mixed case", "DaTa:", "percent"],
  ["leading whitespace", " \t\r\ndata:", "percent"],
  ["whitespace and mixed case", " \tDaTa:", "percent"],
  ["base64", "data:", "base64"],
  // URL parsing removes ASCII tab and newline anywhere and leading C0 controls, so these are data: URLs too.
  ["tab inside the scheme", "da\tta:", "percent"],
  ["newline inside the scheme", "dat\na:", "percent"],
  ["carriage return before the colon", "data\r:", "percent"],
  ["leading C0 control", "\u0001data:", "percent"],
  // Unicode whitespace that trim() removed and the URL parser would not: still refused with the fixed message.
  ["leading no-break space", "\u00a0data:", "percent"],
  ["leading byte order mark", "\ufeffdata:", "percent"],
  ["no-break space then tab inside the scheme", "\u00a0da\tta:", "percent"]
] as const;

function dataReference(prefix: string, encoding: "percent" | "base64", source: string): string {
  return encoding === "base64"
    ? `${prefix}text/javascript;base64,${Buffer.from(source).toString("base64")}`
    : `${prefix}text/javascript,${encodeURIComponent(source)}`;
}

function expectRefusal(error: unknown): void {
  expect(error).toBeInstanceOf(ModuleScopeError);
  expect(error).toMatchObject({ name: "ModuleScopeError", code: "ERR_OMEGA_MODULE_SCOPE", message: refusal });
  // No nested error can carry a resolver message containing the refused payload either.
  expect((error as Error).cause).toBeUndefined();
}

describe("inline user module refusal", () => {
  it.each(cases)("userModuleUrl refuses %s without echoing the reference", (_label, prefix, encoding) => {
    const { root, marker, source } = fixture();
    let error: unknown;
    try { userModuleUrl(dataReference(prefix, encoding, source), root); }
    catch (cause) { error = cause; }
    expectRefusal(error);
    expect(existsSync(marker)).toBe(false);
  });

  it.each(cases)("importUserModule rejects %s before executing module bytes", async (_label, prefix, encoding) => {
    const { root, marker, source } = fixture();
    expect(existsSync(marker)).toBe(false);
    // Calling this async API must return a promise, never throw synchronously.
    const pending = importUserModule(dataReference(prefix, encoding, source), root);
    const settled = pending.then(() => undefined, (cause: unknown) => cause);
    expect(pending).toBeInstanceOf(Promise);
    const error = await settled;
    expect(existsSync(marker)).toBe(false);
    expectRefusal(error);
  });

  it.each(["path", "file URL"] as const)("loads the same module bytes from a package-local %s", async (kind) => {
    const { root, file, marker } = fixture();
    const reference = kind === "path" ? file : pathToFileURL(file).href;
    expect(existsSync(marker)).toBe(false);
    expect(userModuleUrl(reference, root)).toBe(pathToFileURL(file).href);
    const loaded = await importUserModule(reference, root);
    expect(loaded.default).toBe(1);
    expect(readFileSync(marker, "utf8")).toBe(markerBytes);
  });
});
