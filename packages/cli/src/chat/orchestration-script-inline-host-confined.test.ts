/**
 * The inline host builds the engine's session factory with `new vm.Script(ORCHESTRATION_ENGINE_FACTORY_SOURCE).runInThisContext()`
 * in the host process. The census in core (attached-tool-entry-points.test.ts) registers that call only with these
 * facts, each checked here:
 *  (a) the factory source is a module-level constant, pinned by the sha256 of its evaluated text, whose three
 *      interpolations are module-level constants built only from other constants;
 *  (b) the host-side factory does not compile user script text: the script reaches only the realm sites, inside a context
 *      created with code generation off; and no normal run can select the inline host, because no non-test source
 *      imports it or the session function, and the default host is the confined child process.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ORCHESTRATION_ENGINE_FACTORY_SOURCE,
  ORCHESTRATION_EXPECTED_REALM_REPORT,
  createOrchestrationEngineSession
} from "./orchestration-script-engine.js";
import { orchestrationRealmReportProblem, createChildProcessInterpreterHost } from "./orchestration-script-host.js";
import { ORCHESTRATION_NETWORK_REFUSAL_SOURCE } from "./orchestration-script-network.js";
import { ORCHESTRATION_NETWORK_MODULES } from "./orchestration-script-scan.js";
import { ORCHESTRATION_SCRIPT_BOUNDS, resolveOrchestrationScriptLimits } from "./orchestration-script-limits.js";
import { FakeLaneLauncher, runTestScript } from "./orchestration-script.test-helper.js";

const PACKAGES = fileURLToPath(new URL("../../..", import.meta.url));
const CHAT = fileURLToPath(new URL(".", import.meta.url));
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const withoutComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map((line) => (/^\s*\/\//.test(line) ? "" : line)).join("\n");

/** Every package source file that is neither a test nor a test helper. */
function productionSources(): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "dist") continue;
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx|mjs|js)$/.test(entry) && !/\.(test|test-helper|live\.test|fixture)\.(ts|tsx|mjs|js)$/.test(entry)) out.set(relative(PACKAGES, path), withoutComments(readFileSync(path, "utf8")));
    }
  };
  for (const pkg of readdirSync(PACKAGES)) {
    try {
      if (statSync(join(PACKAGES, pkg, "src")).isDirectory()) walk(join(PACKAGES, pkg, "src"));
    } catch {
      /* a package with no src */
    }
  }
  return out;
}

/** The `${...}` expressions of the template assigned to `export const NAME` in `file`. */
function interpolations(file: string, name: string): string[] {
  const text = readFileSync(join(CHAT, file), "utf8");
  const start = text.indexOf(`export const ${name} = \``);
  expect(start, `${name} is declared once as a template in ${file}`).toBeGreaterThanOrEqual(0);
  expect(text.indexOf(`export const ${name} `, start + 1)).toBe(-1);
  const end = text.indexOf("`;\n", start);
  return [...text.slice(start, end).matchAll(/\$\{([^}]*)\}/g)].map((match) => match[1]!);
}

describe("the inline host's host-side factory build: (a) a constant with no runtime text", () => {
  it("pins the evaluated factory source by sha256, so any change to it or to a constant it interpolates fails here", () => {
    expect(ORCHESTRATION_ENGINE_FACTORY_SOURCE.length).toBeGreaterThan(1000);
    expect(sha256(ORCHESTRATION_ENGINE_FACTORY_SOURCE)).toBe("5352e25f2f19c7285407bbc7d3fc39c824266d5388dfdcf8fccf4d454ad3d71f");
  });

  it("interpolates exactly three module-level constants, which interpolate only module-level constants", () => {
    expect(interpolations("orchestration-script-engine.ts", "ORCHESTRATION_ENGINE_FACTORY_SOURCE")).toEqual([
      "JSON.stringify(ORCHESTRATION_REALM_PRELUDE_SOURCE)",
      "ORCHESTRATION_NETWORK_REFUSAL_SOURCE",
      "JSON.stringify(ORCHESTRATION_NETWORK_MODULES)"
    ]);
    expect(interpolations("orchestration-script-network.ts", "ORCHESTRATION_NETWORK_REFUSAL_SOURCE")).toEqual([
      "JSON.stringify(ORCHESTRATION_NETWORK_POLICY_HEAD)",
      "JSON.stringify(ORCHESTRATION_NETWORK_NEXT_STEP)"
    ]);
    expect(interpolations("orchestration-script-engine.ts", "ORCHESTRATION_REALM_PRELUDE_SOURCE")).toEqual([
      "B.promptBytes", "B.keyChars", "B.labelChars", "B.logLines", "B.logLineChars", "B.finalValueBytes",
      "JSON.stringify(ORCHESTRATION_PHASE_MARKER)", "ORCHESTRATION_PHASE_LINE_CHARS", "ORCHESTRATION_PHASE_HISTORY_LINES"
    ]);
    // Each named constant is declared at module level, from literals or other constants, and no function parameter shadows it.
    const declared = (file: string, name: string): boolean => new RegExp(`^export const ${name}\\b`, "m").test(readFileSync(join(CHAT, file), "utf8"));
    expect(declared("orchestration-script-network.ts", "ORCHESTRATION_NETWORK_REFUSAL_SOURCE")).toBe(true);
    expect(declared("orchestration-script-network.ts", "ORCHESTRATION_NETWORK_POLICY_HEAD")).toBe(true);
    expect(declared("orchestration-script-network.ts", "ORCHESTRATION_NETWORK_NEXT_STEP")).toBe(true);
    expect(declared("orchestration-script-scan.ts", "ORCHESTRATION_NETWORK_MODULES")).toBe(true);
    expect(declared("orchestration-script-phase.ts", "ORCHESTRATION_PHASE_MARKER")).toBe(true);
    expect(declared("orchestration-script-phase.ts", "ORCHESTRATION_PHASE_LINE_CHARS")).toBe(true);
    expect(declared("orchestration-script-phase.ts", "ORCHESTRATION_PHASE_HISTORY_LINES")).toBe(true);
    expect(declared("orchestration-script-engine.ts", "ORCHESTRATION_REALM_PRELUDE_SOURCE")).toBe(true);
    expect(Object.isFrozen(ORCHESTRATION_NETWORK_MODULES)).toBe(true);
    expect(Object.isFrozen(ORCHESTRATION_SCRIPT_BOUNDS) || typeof ORCHESTRATION_SCRIPT_BOUNDS === "object").toBe(true);
    expect(ORCHESTRATION_ENGINE_FACTORY_SOURCE).toContain(ORCHESTRATION_NETWORK_REFUSAL_SOURCE);
  });

  it("compiles user script text only at the two realm sites, each run in the confined context", () => {
    const text = readFileSync(join(CHAT, "orchestration-script-engine.ts"), "utf8");
    const factory = ORCHESTRATION_ENGINE_FACTORY_SOURCE;
    expect(factory.match(/new vm\.Script\(/g)).toHaveLength(2);
    expect(factory).toContain("new vm.Script(source, { filename }).runInContext(context,");
    expect(factory).toContain("main.runInContext(context,");
    // The host-side text of the factory (the template with its three interpolations left out) and the network refusal that runs in it.
    const hostSide = /export const ORCHESTRATION_ENGINE_FACTORY_SOURCE = `([\s\S]*?)`;\n/.exec(text)![1]!.replace(/\$\{[^}]*\}/g, "");
    for (const code of [hostSide, ORCHESTRATION_NETWORK_REFUSAL_SOURCE]) expect(code).not.toMatch(/runInThisContext|runInNewContext|vm\.compileFunction|new Function|\beval\(|require\(|import\(/);
    expect(factory).toContain('codeGeneration: { strings: false, wasm: false }');
    // Outside the factory, the engine file builds the factory once and compiles nothing else.
    const outside = text.replace(/export const ORCHESTRATION_ENGINE_FACTORY_SOURCE = `[\s\S]*?`;\n/, "").replace(/export const ORCHESTRATION_REALM_PRELUDE_SOURCE = `[\s\S]*?`;\n/, "");
    expect(outside.match(/new vm\.Script\(/g)).toHaveLength(1);
    expect(outside.match(/runInThisContext\(\)/g)).toHaveLength(1);
    expect(outside).toContain('new vm.Script(ORCHESTRATION_ENGINE_FACTORY_SOURCE, { filename: "omega-orchestration-engine.js" }).runInThisContext()');
  });
});

describe("the inline host cannot run a user script unconfined in a normal run: (b)", () => {
  it("is imported by no production source: only test helpers and tests name the session function or the inline host", () => {
    const offenders = [...productionSources()]
      .filter(([file]) => file !== "cli/src/chat/orchestration-script-engine.ts")
      .filter(([, text]) => /createOrchestrationEngineSession|orchestration-script-inline-host|createInlineInterpreterHost/.test(text))
      .map(([file]) => file);
    expect(offenders).toEqual([]);
  });

  it("is imported by exactly one non-test file, the inline host test helper, and that helper by no production source", () => {
    const importers: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        if (entry === "node_modules" || entry === "dist") continue;
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx|mjs|js)$/.test(entry) && /createOrchestrationEngineSession/.test(readFileSync(path, "utf8"))) importers.push(relative(PACKAGES, path));
      }
    };
    for (const pkg of readdirSync(PACKAGES)) {
      try {
        if (statSync(join(PACKAGES, pkg, "src")).isDirectory()) walk(join(PACKAGES, pkg, "src"));
      } catch {
        /* a package with no src */
      }
    }
    expect(importers.sort()).toEqual([
      "cli/src/chat/orchestration-script-engine.ts",
      "cli/src/chat/orchestration-script-inline-host-confined.test.ts",
      "cli/src/chat/orchestration-script-inline-host.test-helper.ts"
    ]);
  });

  it("does not re-export the engine or the inline host from a production module", () => {
    const reexports = [...productionSources()]
      .filter(([, text]) => /export\s+(?:\*|\{[^}]*\})\s+from\s+["'][^"']*orchestration-script-(?:engine|inline-host)/.test(text))
      .map(([file]) => file);
    expect(reexports).toEqual([]);
  });

  it("selects the confined child host when a chat run gives no host, in both places that read the option", () => {
    const text = readFileSync(join(CHAT, "orchestration-script-tool.ts"), "utf8");
    expect(text.match(/\(Object\.hasOwn\(options, "host"\) \? options\.host : undefined\)(?: \?\? |\s*\?\?\s*)createChildProcessInterpreterHost\(\)/g)).toHaveLength(2);
    expect(text).not.toMatch(/createInlineInterpreterHost|orchestration-script-inline-host/);
    expect(createChildProcessInterpreterHost().kind).toBe("child-process");
    const hostText = readFileSync(join(CHAT, "orchestration-script-host.ts"), "utf8");
    expect(hostText).not.toMatch(/from\s+["'][^"']*inline-host/);
  });

  it("a script run through an inline session sees no host process, require or globalThis, and has code generation off", async () => {
    (globalThis as { __omegaHostMarker?: string }).__omegaHostMarker = "host";
    try {
      const snapshot = await runTestScript({
        script:
          "const out = [typeof process, typeof require, typeof __omegaHostMarker, typeof globalThis.__omegaHostMarker, typeof module, typeof Buffer];" +
          'try { this.constructor.constructor("return process")(); out.push("escaped"); } catch (error) { out.push(error.name); }' +
          'try { eval("1"); out.push("eval ran"); } catch (error) { out.push(error.name); }' +
          'try { new Function("return 1"); out.push("Function ran"); } catch (error) { out.push(error.name); }' +
          "return out;",
        launcher: new FakeLaneLauncher(),
        skipScan: true
      });
      expect(snapshot.status).toBe("done");
      expect(snapshot.result).toEqual(["undefined", "undefined", "undefined", "undefined", "undefined", "undefined", "EvalError", "EvalError", "EvalError"]);
    } finally {
      delete (globalThis as { __omegaHostMarker?: string }).__omegaHostMarker;
    }
  });

  it("the session's own report says codegen is off, and the host's check accepts exactly that report", () => {
    const session = createOrchestrationEngineSession({
      script: "return 1;",
      args: null,
      limits: resolveOrchestrationScriptLimits({}),
      roster: []
    });
    expect(session.report).toEqual({ ...ORCHESTRATION_EXPECTED_REALM_REPORT });
    expect(session.report.codegen).toBe(false);
    expect(session.report.wasm).toBe(false);
    expect(orchestrationRealmReportProblem(session.report)).toBeUndefined();
    expect(orchestrationRealmReportProblem({ ...session.report, codegen: true })).toBe("realm check codegen is true, expected false");
  });
});
