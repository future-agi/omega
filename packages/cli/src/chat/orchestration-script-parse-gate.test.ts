import { readFileSync } from "node:fs";
import { InMemoryOmegaDurableTaskJournalStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import type { OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import type { OrchestrationShapeFinding } from "./orchestration-script-scan.js";
import { runTestScript, throwingLauncher } from "./orchestration-script.test-helper.js";

/** The shape-gate API of the scan module; a missing export fails the test that needs it by name. */
async function gateApi() {
  const scan = await import("./orchestration-script-scan.js");
  if ("loadOrchestrationScriptParser" in scan) await scan.loadOrchestrationScriptParser();
  for (const name of ["checkOrchestrationScriptShape", "ORCHESTRATION_SCRIPT_WRAPPER_PREFIX", "ORCHESTRATION_SCRIPT_WRAPPER_SUFFIX"]) {
    if (!(name in scan)) throw new Error(`orchestration-script-scan.ts does not export ${name}`);
  }
  return scan;
}

/** A host whose open() is counted and throws: a run that reaches it has passed every gate. */
function refusingHost(): { readonly host: OrchestrationInterpreterHost; readonly opens: () => number } {
  let opens = 0;
  return {
    opens: () => opens,
    host: {
      kind: "inline",
      async open() {
        opens += 1;
        throw new Error("the shape gate let this script reach the interpreter host");
      }
    }
  };
}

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

const ACCEPTED: readonly string[] = [
  "return 1;",
  "",
  "return 1; // a trailing line comment",
  "const f = function () { return { a: { b: 1 } }; };\nasync function g(x) { return await agent(x); }\nconst h = (y) => { if (y) { return [y]; } return []; };\nreturn [f(), await g('p'), h(1)];",
  "const s = `a ${ { b: '}' }.b } c ${`nested ${'{'}`}`;\nreturn s;",
  "// } a closing brace in a line comment\n/* })(); (async () => { */\nreturn '}';",
  "const r = /[{}]+/g;\nconst q = /\\}\\)\\(\\)/;\nreturn ['a{b}'.replace(r, ''), q.source];",
  "if (true) /`/.test('x');\nreturn 1;",
  "const text = '\\n})()\\n';\nreturn text;",
  "const out = await parallel(['a', 'b'], async (p) => { const r = await agent(p); log('got ' + p); return r; });\nreturn out;"
];

interface Escape {
  readonly name: string;
  readonly script: string;
  /** The script line (1-based) on which the wrapper is closed early. */
  readonly line: number;
}

const ESCAPES: readonly Escape[] = [
  { name: "plain early close", script: "return 1;\n})(); globalThis.x = 1; (async () => {", line: 2 },
  { name: "early close on the first line", script: "return 1; })(); log('outside'); (async () => {", line: 1 },
  { name: "template literal with a brace in its substitution", script: "const t = `${'}'}`;\nreturn t;\n})(); log('outside'); (async () => {", line: 3 },
  { name: "block comment with a brace", script: "/* } */ return 1;\n})(); log('outside'); (async () => {", line: 2 },
  { name: "regex after a paren that the token scanner reads as division", script: "if (true) /`/.test('x');\n})(); globalThis.x = 1; (async () => {", line: 2 },
  { name: "indented close after blank lines", script: "const a = 1;\n\n   return a; })(); log('outside'); (async () => {", line: 3 }
];

/** Passes the token scan (no refused identifiers) and closes the wrapper early. */
const OUTSIDE = "return 1;\n})(); log('outside'); (async () => {";
/**
 * Escapes the engine's real wrapper (which sits inside a bridge call) and hides `globalThis` from the token scanner
 * behind a regex the scanner reads as division followed by a backtick.
 */
const BRIDGE_ESCAPE = "if (true) /`/.test('x');\nreturn 1;\n})(), 0); globalThis.leaked = 1; void ((async () => {";

describe("orchestration script shape gate: the wrapper", () => {
  it("the wrapper constants are the text the engine puts around the script", async () => {
    const { ORCHESTRATION_SCRIPT_WRAPPER_PREFIX, ORCHESTRATION_SCRIPT_WRAPPER_SUFFIX } = await gateApi();
    expect(ORCHESTRATION_SCRIPT_WRAPPER_PREFIX).toBe('(async () => {"use strict";\n');
    expect(ORCHESTRATION_SCRIPT_WRAPPER_SUFFIX).toBe("\n})()");
    // The engine builds its wrapper inside a template literal, where a newline is spelled `\\n`.
    const engineText = readFileSync(new URL("./orchestration-script-engine.ts", import.meta.url), "utf8");
    const asEngineText = (text: string): string => text.replaceAll("\n", "\\\\n");
    expect(engineText).toContain(`${asEngineText(ORCHESTRATION_SCRIPT_WRAPPER_PREFIX)}' + input.script + "${asEngineText(ORCHESTRATION_SCRIPT_WRAPPER_SUFFIX)}`);
  });
});

describe("orchestration script shape gate: checkOrchestrationScriptShape", () => {
  it("accepts ordinary scripts with nested functions, braces in templates, comments and regex literals", async () => {
    const { checkOrchestrationScriptShape } = await gateApi();
    for (const script of ACCEPTED) expect({ script, findings: checkOrchestrationScriptShape(script) }).toEqual({ script, findings: [] });
  });

  for (const escape of ESCAPES) {
    it(`refuses a script that closes the wrapper early: ${escape.name}`, async () => {
      const { checkOrchestrationScriptShape } = await gateApi();
      const findings = checkOrchestrationScriptShape(escape.script);
      expect(findings.length).toBeGreaterThan(0);
      const finding = findings[0]!;
      expect(finding.reason).toBe("outside_wrapper");
      expect(finding.line).toBe(escape.line);
      const lineText = escape.script.split("\n")[escape.line - 1]!;
      expect(finding.column).toBeGreaterThanOrEqual(1);
      expect(finding.column).toBeLessThanOrEqual(lineText.length + 1);
      expect(typeof finding.message).toBe("string");
      expect(finding.message.length).toBeGreaterThan(0);
    });
  }

  it("refuses a script that escapes the engine's bridge call", async () => {
    const { checkOrchestrationScriptShape } = await gateApi();
    const findings = checkOrchestrationScriptShape(BRIDGE_ESCAPE);
    expect(findings.length).toBeGreaterThan(0);
    expect(["outside_wrapper", "syntax"]).toContain(findings[0]!.reason);
    for (const finding of findings) {
      expect(finding.line).toBeGreaterThanOrEqual(1);
      expect(finding.line).toBeLessThanOrEqual(BRIDGE_ESCAPE.split("\n").length);
    }
  });

  it("reports a syntax error with script-relative coordinates", async () => {
    const { checkOrchestrationScriptShape } = await gateApi();
    const findings: readonly OrchestrationShapeFinding[] = checkOrchestrationScriptShape("const a = 1;\nconst = 2;");
    expect(findings.length).toBeGreaterThan(0);
    expect(findings[0]).toMatchObject({ reason: "syntax", line: 2 });
  });

  it("refuses a script that swallows the wrapper's close in an unterminated comment or template", async () => {
    const { checkOrchestrationScriptShape } = await gateApi();
    for (const script of ["return 1; /*", "return `"]) {
      const findings = checkOrchestrationScriptShape(script);
      expect(findings.length).toBeGreaterThan(0);
      expect(findings[0]!.reason).toBe("syntax");
    }
  });
});

describe("orchestration script shape gate: in a run", () => {
  it("a script that closes the wrapper early is refused before host.open and before any journal record", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const never = throwingLauncher();
    const refusing = refusingHost();
    const snapshot = await runTestScript({ script: OUTSIDE, launcher: never, journal, host: refusing.host });
    expect(snapshot.status).toBe("refused");
    expect(snapshot.reason).toBe("script_refused");
    expect(snapshot).toMatchObject({ shapeFindings: [{ reason: "outside_wrapper", line: 2 }] });
    expect(refusing.opens()).toBe(0);
    expect(never.calls()).toBe(0);
    expect(await journal.list()).toEqual([]);
  });

  it("unsafeSkipStaticScanForTests skips the token scan only, not the shape gate", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const never = throwingLauncher();
    const refusing = refusingHost();
    const snapshot = await runTestScript({ script: OUTSIDE, launcher: never, journal, host: refusing.host, skipScan: true });
    expect(snapshot.status).toBe("refused");
    expect(snapshot.reason).toBe("script_refused");
    expect(snapshot).toMatchObject({ shapeFindings: [{ reason: "outside_wrapper" }] });
    expect(refusing.opens()).toBe(0);
    expect(await journal.list()).toEqual([]);
  });

  it("a script that escapes the bridge call past the token scanner does not reach the interpreter", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const never = throwingLauncher();
    const counted = await countingHost();
    const snapshot = await runTestScript({ script: BRIDGE_ESCAPE, launcher: never, journal, host: counted.host });
    expect(snapshot.status).not.toBe("done");
    expect(["script_refused", "script_syntax_error"]).toContain(snapshot.reason);
    expect((snapshot as { shapeFindings?: readonly unknown[] }).shapeFindings?.length ?? 0).toBeGreaterThan(0);
    expect(counted.opens()).toBe(0);
    expect(never.calls()).toBe(0);
    expect(await journal.list()).toEqual([]);
  });

  it("an ordinary script passes the gate and runs", async () => {
    await gateApi();
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const counted = await countingHost();
    const snapshot = await runTestScript({ script: "const s = `${'}'}`; /* } */ return s + '{';", launcher: throwingLauncher(), journal, host: counted.host });
    expect(snapshot.status).toBe("done");
    expect(snapshot.result).toBe("}{");
    expect(counted.opens()).toBe(1);
    expect((snapshot as { shapeFindings?: readonly unknown[] }).shapeFindings ?? []).toEqual([]);
  });
});

describe("orchestration script shape gate: deep nesting", () => {
  const DEEP = `${"(".repeat(20000)}1${")".repeat(20000)};`;

  it("a deeply nested script within the size cap yields a syntax finding instead of throwing", async () => {
    const { checkOrchestrationScriptShape } = await gateApi();
    expect(Buffer.byteLength(DEEP)).toBeLessThan(64 * 1024);
    const findings = checkOrchestrationScriptShape(DEEP);
    expect(findings).toEqual([{ reason: "syntax", line: 1, column: 1, message: "the script could not be parsed: it is nested too deeply" }]);
  });

  it("a run of that script ends at the gate and starts nothing", async () => {
    const refusing = refusingHost();
    const never = throwingLauncher();
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const snapshot = await runTestScript({ script: DEEP, launcher: never, host: refusing.host, journal });
    expect({ status: snapshot.status, reason: snapshot.reason }).toEqual({ status: "failed", reason: "script_syntax_error" });
    expect(snapshot.shapeFindings?.[0]?.reason).toBe("syntax");
    expect(refusing.opens()).toBe(0);
    expect(never.calls()).toBe(0);
    expect(await journal.list()).toEqual([]);
  });
});
