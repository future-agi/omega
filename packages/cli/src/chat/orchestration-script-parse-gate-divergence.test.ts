import { readFileSync } from "node:fs";
import { InMemoryOmegaDurableTaskJournalStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import type { OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import { runTestScript, throwingLauncher } from "./orchestration-script.test-helper.js";

const load = async () => {
  const scan = await import("./orchestration-script-scan.js");
  await scan.loadOrchestrationScriptParser();
  return scan;
};

/**
 * In a classic script `<!--` comments out the rest of its line, so the engine reads line 2 as code that closes the
 * bridge call. TypeScript reads `<`, `!`, `--` and a template literal that runs to line 3, which parses as one
 * wrapper. The token scanner reads the same template, so it does not see `globalThis` either.
 */
const HTML_COMMENT_ESCAPE = "let a = 1; a <!-- `\n})(), 0); globalThis.leaked = 1; void ((async () => {\n-->`";

/** An inline host that counts open() calls. */
async function countingHost(): Promise<{ readonly host: OrchestrationInterpreterHost; readonly opens: () => number }> {
  const { createInlineInterpreterHost } = await import("./orchestration-script-inline-host.test-helper.js");
  const inner = createInlineInterpreterHost();
  let opens = 0;
  return {
    opens: () => opens,
    host: {
      kind: "inline",
      async open(input, options) {
        opens += 1;
        return await inner.open(input, options);
      }
    }
  };
}

describe("orchestration script shape gate: the bridge call", () => {
  it("the bridge call constants are the text the engine puts around the wrapper", async () => {
    const { ORCHESTRATION_SCRIPT_START_CALL, ORCHESTRATION_SCRIPT_WRAPPER_PREFIX, ORCHESTRATION_SCRIPT_WRAPPER_SUFFIX } = await load();
    const engineText = readFileSync(new URL("./orchestration-script-engine.ts", import.meta.url), "utf8");
    const asEngineText = (text: string): string => text.replaceAll("\n", "\\\\n");
    const { head, operation, tail } = ORCHESTRATION_SCRIPT_START_CALL;
    expect(engineText).toContain(
      `'${head}' + JSON.stringify(token) + '${operation}${asEngineText(ORCHESTRATION_SCRIPT_WRAPPER_PREFIX)}' + input.script + "${asEngineText(ORCHESTRATION_SCRIPT_WRAPPER_SUFFIX)}${tail}"`
    );
  });
});

describe("orchestration script shape gate: text the engine and the parser read differently", () => {
  it("refuses an HTML-like comment that hides an escape from the parser and the token scanner", async () => {
    const { checkOrchestrationScriptShape, scanOrchestrationScript } = await load();
    expect(scanOrchestrationScript(HTML_COMMENT_ESCAPE)).toEqual([]);
    const findings = checkOrchestrationScriptShape(HTML_COMMENT_ESCAPE);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ reason: "outside_wrapper", line: 1, column: 14 });
  });

  it("accepts `<!--` inside strings, templates, regex literals and comments, and `< !--` with a space", async () => {
    const { checkOrchestrationScriptShape } = await load();
    for (const script of [
      "return '<!-- a -->';",
      "return `<!--\n-->`;",
      "return /<!--/.test('x');",
      "// <!--\n/* <!-- */ return 1;",
      "let a = 2; return 1 < !--a;"
    ]) expect({ script, findings: checkOrchestrationScriptShape(script) }).toEqual({ script, findings: [] });
  });

  it("refuses `-->` at the start of a line as a syntax error", async () => {
    const { checkOrchestrationScriptShape } = await load();
    for (const script of ["let x = 1;\n--> x", "/*\n*/--> x"]) expect(checkOrchestrationScriptShape(script)[0]).toMatchObject({ reason: "syntax", line: 2 });
  });

  it("refuses TypeScript-only syntax and JSX as syntax the engine cannot run", async () => {
    const { checkOrchestrationScriptShape } = await load();
    for (const script of ["let x: number = 1;", "return args!;", "return args as any;", "enum E { A }", "function f<T>(a?: T) { return a; }", "return <b>x</b>;", "return <></>;"]) {
      const findings = checkOrchestrationScriptShape(script);
      expect({ script, reason: findings[0]?.reason }).toEqual({ script, reason: "syntax" });
    }
  });

  it("maps positions to script lines across CRLF and Unicode line separators", async () => {
    const { checkOrchestrationScriptShape } = await load();
    expect(checkOrchestrationScriptShape("const a = 1;\r\nconst b = 2;\r\nconst = 3;")[0]).toMatchObject({ reason: "syntax", line: 3, column: 7 });
    expect(checkOrchestrationScriptShape("const a = 1;\u2028return a; })(), 0); log(1); void ((async () => {")[0]).toMatchObject({ reason: "outside_wrapper", line: 2, column: 11 });
  });

  it("refuses a script that adds statements after the wrapper without closing it early", async () => {
    const { checkOrchestrationScriptShape } = await load();
    // The bridge call ends inside the script: a `;` after the wrapper would be a second top-level statement.
    const findings = checkOrchestrationScriptShape("return 1;\n})()); log('outside'); __omegaBridge('x', 'start', (async () => {");
    expect(findings.length).toBeGreaterThan(0);
    expect(findings[0]).toMatchObject({ reason: "outside_wrapper", line: 2 });
  });

  it("a run refuses the HTML-like comment escape before host.open and before any journal record", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const noLaunch = throwingLauncher();
    const counted = await countingHost();
    const snapshot = await runTestScript({ script: HTML_COMMENT_ESCAPE, launcher: noLaunch, journal, host: counted.host });
    expect(snapshot.status).toBe("refused");
    expect(snapshot.reason).toBe("script_refused");
    expect(snapshot).toMatchObject({ shapeFindings: [{ reason: "outside_wrapper", line: 1 }] });
    expect(counted.opens()).toBe(0);
    expect(noLaunch.calls()).toBe(0);
    expect(await journal.list()).toEqual([]);
  });
});
