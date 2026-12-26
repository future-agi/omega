import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defineWorkflow, inputStep, outputStep, workflowEdge } from "@omega/core";
import { definitionReason, importLoadError } from "./module-errors.js";

// Node's own ERR_MODULE_NOT_FOUND for a relative import that resolved to a missing file.
function notFound(missing: string, importer: string): Error {
  return Object.assign(new Error(`Cannot find module '${missing}' imported from ${importer}`), {
    code: "ERR_MODULE_NOT_FOUND",
  });
}

describe("importLoadError for a .js import of a TypeScript source (omega dev, Node type stripping)", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-module-errors-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("names the .ts source and the import to write when ./tools.js is missing but tools.ts exists (prod cli_crash fcda54b8)", () => {
    writeFileSync(path.join(root, "tools.ts"), "export const tools = [];\n");
    const error = importLoadError(
      notFound(path.join(root, "tools.js"), path.join(root, "quickstart.ts")),
      {
        id: "workflow",
        module: "./quickstart.ts",
        root,
      },
    );
    expect(error.code).toBe("module_failed");
    expect(error.message).toBe(
      'Entry "workflow": ./quickstart.ts imports ./tools.js, which does not exist; its TypeScript source ./tools.ts does. omega dev runs TypeScript with Node\'s type stripping, which does not map a .js import to the .ts file.',
    );
    expect(error.hint).toBe(
      'Import ./tools.ts instead of ./tools.js (TypeScript allows it with "allowImportingTsExtensions" and "noEmit" or "rewriteRelativeImportExtensions"), then restart omega dev.',
    );
  });

  it("maps .mjs to .mts and names those extensions", () => {
    writeFileSync(path.join(root, "util.mts"), "export {};\n");
    const mjs = importLoadError(notFound(path.join(root, "util.mjs"), path.join(root, "app.ts")), {
      id: "app",
      module: "./app.ts",
      root,
    });
    expect(mjs.hint).toContain("Import ./util.mts instead of ./util.mjs");
    expect(mjs.message).toContain("does not map a .mjs import to the .mts file");
  });

  it("never points at a .tsx source: the protected worker refuses .tsx (SOURCE_FORMAT_UNSUPPORTED)", () => {
    writeFileSync(path.join(root, "view.tsx"), "export {};\n");
    const error = importLoadError(notFound(path.join(root, "view.js"), path.join(root, "app.ts")), {
      id: "app",
      module: "./app.ts",
      root,
    });
    expect(error.hint).toBe("Fix the import path in that module.");
  });

  it("gives no TypeScript hint under node_modules, where Node does not strip types", () => {
    const dir = path.join(root, "node_modules", "pkg");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "index.ts"), "export {};\n");
    const error = importLoadError(notFound(path.join(dir, "index.js"), path.join(root, "app.ts")), {
      id: "app",
      module: "./app.ts",
      root,
    });
    expect(error.hint).toBe("Fix the import path in that module.");
  });

  it("keeps the plain missing-file error when no TypeScript source exists", () => {
    const error = importLoadError(
      notFound(path.join(root, "tools.js"), path.join(root, "quickstart.ts")),
      {
        id: "workflow",
        module: "./quickstart.ts",
        root,
      },
    );
    expect(error).toEqual({
      code: "module_failed",
      message: 'Entry "workflow": ./quickstart.ts imports ./tools.js, which does not exist.',
      hint: "Fix the import path in that module.",
    });
  });

  it("still reports a missing package as missing_dependency", () => {
    const error = importLoadError(
      Object.assign(
        new Error(`Cannot find package 'zod' imported from ${path.join(root, "app.ts")}`),
        { code: "ERR_MODULE_NOT_FOUND" },
      ),
      { id: "app", module: "./app.ts", root },
    );
    expect(error.code).toBe("missing_dependency");
  });
});

describe("importLoadError for invalid JSON", () => {
  // Node's message for invalid JSON: the absolute file path, then V8's reason, which quotes the start of the content.
  function invalidJson(file: string): SyntaxError {
    return new SyntaxError(`${file}: Unexpected token 'S', "SECRET-CON"... is not valid JSON`);
  }
  const root = path.join(tmpdir(), "omega-module-errors-json", "project");

  it("names the file relative to the project and leaves out its content and the absolute path", () => {
    const error = importLoadError(invalidJson(path.join(root, "data", "broken.json")), { id: "workflow", module: "./flow.ts", root });
    expect(error).toEqual({
      code: "module_failed",
      message: 'Entry "workflow": ./flow.ts loads ./data/broken.json, which is not valid JSON.',
      hint: "Fix the JSON in ./data/broken.json, then save or restart omega dev."
    });
    expect(JSON.stringify(error)).not.toContain("SECRET");
    expect(JSON.stringify(error)).not.toContain(root);
  });

  it("names only the file name for a JSON file outside the project", () => {
    const error = importLoadError(invalidJson(path.join(path.dirname(root), "elsewhere", "settings.json")), { id: "workflow", module: "./flow.ts", root });
    expect(error.message).toBe('Entry "workflow": ./flow.ts loads settings.json, which is not valid JSON.');
    expect(JSON.stringify(error)).not.toContain("SECRET");
    expect(JSON.stringify(error)).not.toContain(path.dirname(root));
  });

  it("keeps the general message for a SyntaxError that is not about a JSON file, without the word of the source", () => {
    const error = importLoadError(new SyntaxError("Unexpected identifier 'x'"), { id: "workflow", module: "./flow.ts", root });
    expect(error.message).toBe('Entry "workflow": importing ./flow.ts failed: SyntaxError: Unexpected identifier');
  });
});

describe("an error that announces a list of reasons", () => {
  const failed = (message: string) => importLoadError(new Error(message), { id: "booker", module: "./src/booker.ts", root: "/p" }).message;
  const reasonOf = (message: string) => definitionReason(new Error(message));

  it("gives the reasons of a wrong workflow definition, as the core writes them", () => {
    const wrong = () => defineWorkflow({
      id: "booking", name: "Booking", steps: [inputStep(), outputStep("answer")],
      edges: [workflowEdge("input", "bok"), workflowEdge("nowhere", "answer")]
    });
    let error: unknown;
    try { wrong(); } catch (caught) { error = caught; }
    const said = importLoadError(error, { id: "booker", module: "./src/booker.ts", root: "/p" }).message;
    expect(said).toMatch(/^Entry "booker": importing \.\/src\/booker\.ts failed: Error: Invalid workflow definition: /);
    expect(said).toContain('"bok"');
    expect(said).toContain('"nowhere"');
    expect(said).not.toContain("\n");
  });

  it("counts what it leaves out, and keeps a very long list short", () => {
    const reasons = Array.from({ length: 8 }, (_, index) => `$.edges[${index}]: wrong.`);
    expect(failed(["Invalid workflow definition:", ...reasons].join("\n")))
      .toBe(`Entry "booker": importing ./src/booker.ts failed: Error: Invalid workflow definition: ${reasons.slice(0, 5).join(" ")} (and 3 more)`);
    const long = `$.name: ${"x".repeat(5_000)}`;
    expect(reasonOf(["Invalid AgentSpec:", "$.id: missing", long, "$.model: unknown"].join("\n"))).toBe("Invalid AgentSpec: $.id: missing (and 2 more)");
    expect(reasonOf(`Invalid AgentSpec:\n${long}`)).toBe("Invalid AgentSpec: 1 reason, too long to show.");
    expect(reasonOf(`Invalid AgentSpec:\n${long}\n${long}`)).toBe("Invalid AgentSpec: 2 reasons, too long to show.");
  });

  it("does the same for an error thrown while an entry is set up", () => {
    expect(reasonOf("Agent contract blocked:\n$.tools[0]: not registered\n$.model: unknown")).toBe("Agent contract blocked: $.tools[0]: not registered $.model: unknown");
    expect(reasonOf("defineWorkflow requires at least one step.")).toBe("defineWorkflow requires at least one step.");
    expect(reasonOf("The table is closed\nsince noon")).toBeUndefined();
  });

  it("shows no line of an error of the project's own code, whatever its first line announces", () => {
    const value = "made-up-value-7f3a";
    const own = [
      `Invalid environment variables:\n  API_KEY: received ${value}\n  in /home/someone`,
      `Invalid settings:\n- API_KEY: got "${value}"`,
      `Bad config:\n$.key: ${value}`,
      `Invalid workflow definition\n$.key: ${value}`
    ];
    for (const message of own) {
      expect(failed(message)).toBe('Entry "booker": importing ./src/booker.ts failed: Error');
      expect(reasonOf(message)).toBeUndefined();
    }
    // A reason of Omega's own is one line; what a value with a line break puts after it is left out.
    expect(reasonOf(`Invalid AgentSpec:\n$.name: too long\n${value}\n$.model: unknown`)).toBe("Invalid AgentSpec: $.name: too long $.model: unknown");
  });

  it("gives nothing of any other error's text", () => {
    expect(failed("The table is closed\n    const key = 1;\n    ^")).toBe('Entry "booker": importing ./src/booker.ts failed: Error');
    expect(failed("Invalid workflow definition:")).toBe('Entry "booker": importing ./src/booker.ts failed: Error: Invalid workflow definition:');
  });
});
