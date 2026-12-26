// How the worker's TypeScript loader is chosen and how a TypeScript import failure becomes a load error. The
// errors here are made by a real Node child process importing real files (no model is involved).
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { chooseStudioTypeScript, STUDIO_STRIP_TYPES_NODE, typeScriptLoadError, versionAtLeast } from "./typescript.js";
import { spawnChild } from "../../e2e/run-child.js";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function temp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-ts-"));
  dirs.push(dir);
  return dir;
}

/** Imports `file` in a fresh Node process and returns the error it threw, rebuilt with its code and stack. */
async function importError(file: string, flags: readonly string[] = []): Promise<Error & { code?: string | undefined }> {
  const script = `import(${JSON.stringify(pathToFileURL(file).href)}).then(() => process.stdout.write("null"), ` +
    "(e) => process.stdout.write(JSON.stringify({ name: e.name, message: e.message, code: e.code, stack: e.stack })))";
  const result = await spawnChild(process.execPath, [...flags, "-e", script], { encoding: "utf8" });
  const raw = JSON.parse(result.stdout) as { name: string; message: string; code?: string; stack: string };
  const error = raw.name === "SyntaxError" ? new SyntaxError(raw.message) : new Error(raw.message);
  return Object.assign(error, { code: raw.code, stack: raw.stack });
}

describe("worker TypeScript loading", () => {
  it("keeps installed tsx as launch advice; otherwise chooses native stripping or none", () => {
    const project = temp();
    expect(chooseStudioTypeScript(project, "22.18.0", [])).toEqual({ loader: "strip-types", execArgv: [] });
    expect(chooseStudioTypeScript(project, "22.17.1", [])).toEqual({ loader: "none", execArgv: [] });
    expect(chooseStudioTypeScript(project, "22.23.3", ["--no-experimental-strip-types"]).loader).toBe("none");
    writeFileSync(path.join(project, "package.json"), JSON.stringify({ devDependencies: { tsx: "4.22.3" } }));
    // Declared but not installed: not used.
    expect(chooseStudioTypeScript(project, "22.23.3", []).loader).toBe("strip-types");
    mkdirSync(path.join(project, "node_modules"));
    symlinkSync(path.join(repo, "node_modules", ".pnpm", "tsx@4.22.3", "node_modules", "tsx"), path.join(project, "node_modules", "tsx"), "dir");
    const tsx = chooseStudioTypeScript(project, "22.10.0", []);
    expect(tsx.loader).toBe("tsx");
    expect(tsx.execArgv[0]).toBe("--import");
    expect(tsx.execArgv[1]).toMatch(/^file:\/\/.*\/tsx\/dist\/loader\.mjs$/);
    expect(versionAtLeast("v22.18.0", "22.18.0")).toBe(true);
    expect(versionAtLeast("23.0.0", "22.18.0")).toBe(true);
    expect(versionAtLeast("22.9.9", "22.18.0")).toBe(false);
  });

  it("keeps truthful non-tsx diagnostics but never recommends a loader preload", async () => {
    const root = temp();
    mkdirSync(path.join(root, "entries"));
    const files = {
      enum: path.join(root, "entries", "enum.ts"), syntax: path.join(root, "entries", "syntax.ts"), plain: path.join(root, "entries", "plain.ts")
    };
    writeFileSync(files.enum, "enum Lane { Fast }\nexport const lane = Lane.Fast;\n");
    writeFileSync(files.syntax, "export const ok = 1;\nexport const broken = {\n");
    writeFileSync(files.plain, "export const plain: number = 1;\n");
    const unsupported = typeScriptLoadError(await importError(files.enum), "lanes", "./entries/enum.ts", root, "strip-types")!;
    expect(unsupported.message).toBe('Entry "lanes": ./entries/enum.ts:1 uses TypeScript that Node\'s type stripping cannot run: ' +
      "TypeScript enum is not supported in strip-only mode.");
    expect(unsupported.hint).toBe("Use const objects or a JS build step.");
    const syntax = typeScriptLoadError(await importError(files.syntax), "broken", "./entries/syntax.ts", root, "strip-types")!;
    expect(syntax.message).toMatch(/^Entry "broken": \.\/entries\/syntax\.ts:2 has a syntax error: /);
    expect(syntax.hint).toBe("Fix it and save; Studio reloads on its own.");
    const none = typeScriptLoadError(await importError(files.plain, ["--no-experimental-strip-types"]), "plain", "./entries/plain.ts", root, "none")!;
    expect(none.message).toBe(`Entry "plain": ./entries/plain.ts is TypeScript, and this worker uses only Node's type stripping (Node ${process.versions.node}).`);
    expect(none.hint).toContain("Node 22.18.0 or later");
    expect(none.hint).toContain("JS build step");
    expect(none.hint).not.toContain("tsx");
    expect(typeScriptLoadError(new Error("boom"), "x", "./x.ts", root, "strip-types")).toBeUndefined();
    const windowsRoot = "C:\\work\\repo";
    const windowsError = new SyntaxError("Unexpected end of input");
    windowsError.stack = `SyntaxError: Unexpected end of input\n    at ${windowsRoot}\\entries\\broken.ts:7`;
    expect(typeScriptLoadError(windowsError, "windows", "./entries/broken.ts", windowsRoot, "strip-types")).toMatchObject({
      message: "Entry \"windows\": ./entries/broken.ts:7 has a syntax error: Unexpected end of input"
    });
  });
});


describe("Studio c2.6 TypeScript product guards", () => {
  const guidance = "Studio runs TypeScript with Node's type stripping; enums and namespaces aren't supported. Use const objects or a JS build step.";
  const floor = (found: string) => `Studio TypeScript entries require Node ${STUDIO_STRIP_TYPES_NODE} or later; found Node ${found}. Upgrade Node or use a JS build step.`;

  it("reports a real imported enum in a project declaring tsx as one message, with the failing file and line", async () => {
    const root = temp();
    mkdirSync(path.join(root, "entries"));
    // No tsx installation is needed: declaring it does not turn on a worker preload.
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module", devDependencies: { tsx: "4.22.3" } }));
    writeFileSync(path.join(root, "entries", "enum.ts"), "enum Lane { Fast }\nexport const lane = Lane.Fast;\n");
    const entry = path.join(root, "entries", "router.ts");
    writeFileSync(entry, 'export { lane } from "./enum.ts";\n');
    expect(typeScriptLoadError(await importError(entry), "lanes", "./entries/router.ts", root, "strip-types")).toEqual({
      code: "module_failed", message: `Entry "lanes": ./entries/enum.ts:1: ${guidance}`, hint: null
    });
  });

  it.each(["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"])("recognizes a tsx declaration in %s without resolving or installing it", (field) => {
    const root = temp();
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ [field]: { tsx: "4.22.3" } }));
    writeFileSync(path.join(root, "namespace.ts"), "\n\n\n\n\n\nnamespace X {}\n");
    const error = Object.assign(new Error("TypeScript namespace declaration is not supported in strip-only mode"), {
      code: "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX", stack: `${path.join(root, "namespace.ts")}:7\nnamespace X {}`
    });
    expect(typeScriptLoadError(error, "x", "./entry.ts", root, "strip-types")).toEqual({
      code: "module_failed", message: `Entry "x": ./namespace.ts:7: ${guidance}`, hint: null
    });
  });

  it("recognizes strip-only text without a code, never includes a stack, and falls back to the entry file", () => {
    const root = temp();
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ devDependencies: { tsx: "4.22.3" } }));
    const error = new SyntaxError("Parse failure\nTypeScript parameter property is not supported in strip-only mode");
    error.stack = "SyntaxError: private details\n    at node:internal/modules/typescript:1:1";
    expect(typeScriptLoadError(error, "properties", "./properties.ts", root, "strip-types")).toEqual({
      code: "module_failed", message: `Entry "properties": ./properties.ts: ${guidance}`, hint: null
    });
    expect(typeScriptLoadError(new Error("ordinary import failure"), "x", "./x.ts", root, "strip-types")).toBeUndefined();
  });

  it.each(["20.19.0", "22.17.1", "v22.17.1"])("refuses TypeScript entries on %s even when the project declares tsx", (nodeVersion) => {
    const root = temp();
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ devDependencies: { tsx: "4.22.3" } }));
    for (const extension of ["ts", "mts", "cts", "tsx"]) {
      expect(() => chooseStudioTypeScript(root, nodeVersion, [], [`./entry.${extension}`])).toThrow(floor(nodeVersion));
    }
  });

  it("refuses below the floor even when tsx is installed, before its advisory loader is selected", () => {
    const root = temp();
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ devDependencies: { tsx: "4.22.3" } }));
    mkdirSync(path.join(root, "node_modules"));
    symlinkSync(path.join(repo, "node_modules", ".pnpm", "tsx@4.22.3", "node_modules", "tsx"), path.join(root, "node_modules", "tsx"), "dir");
    expect(() => chooseStudioTypeScript(root, "22.17.1", [], ["./entry.ts"])).toThrow(floor("22.17.1"));
  });

  it("accepts the floor and later versions, and does not add a floor for JavaScript-only or empty projects", () => {
    const root = temp();
    for (const nodeVersion of [STUDIO_STRIP_TYPES_NODE, "22.18.1", "24.0.0"]) {
      expect(chooseStudioTypeScript(root, nodeVersion, [], ["./entry.ts"])).toEqual({ loader: "strip-types", execArgv: [] });
    }
    for (const entries of [[], ["./entry.js", "./other.mjs"], ["./directory.ts/entry.js"]]) {
      expect(chooseStudioTypeScript(root, "22.17.1", [], entries)).toEqual({ loader: "none", execArgv: [] });
    }
    expect(() => chooseStudioTypeScript(root, "22.17.1", [], ["./entry.js", "./other.ts"])).toThrow(floor("22.17.1"));
  });
});
