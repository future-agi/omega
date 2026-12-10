import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Lead ruling 251 (after R1-safer-defaults-D4-b's repair checks 2 to 4): `omega blueprint validate` and `compile` said
// "Compile: ready" and "0 error(s)" for a block guardrail node whose builtin "pattern" has no string pattern (`42`, or
// none). That node compiles to a guardrail with no check, which `omega run` refuses, and the same guardrail in a spec
// file fails `omega validate` and `omega run` on the schema. Compiling now reports such a node as an error, by the rule
// the strict guardrail check uses (`declaresEnforcingCheck`), writes no spec and exits 1. Real `omega` processes against
// the built CLI, the keyless `echo` model, a fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR for every run; no network.

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const SPEC = {
  id: "ticket-agent",
  name: "Ticket Agent",
  instructions: "Help.",
  model: "echo",
  guardrails: [
    { id: "no-secrets", description: "Never reveal credentials.", severity: "block", builtin: "secrets" },
    { id: "no-ticket-ids", description: "Never echo ticket ids.", severity: "block", builtin: "pattern", pattern: "\\bINT-\\d+\\b" }
  ]
};
const NODE = "guardrail_no_ticket_ids";
const ERROR_PREFIX = `Block guardrail "no-ticket-ids" (node "${NODE}")`;
const BLOCKED = 'The "no-ticket-ids" guardrail blocked this request.';

interface BlueprintNode {
  readonly id: string;
  readonly kind: string;
  config?: Record<string, unknown>;
}
interface CliRun {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

let scratch = "";
let blueprint: { nodes: BlueprintNode[] } = { nodes: [] };
let nodeIndex = -1;

/** Runs `omega <args>` in the scratch directory with a fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR. */
async function omega(args: readonly string[]): Promise<CliRun> {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: scratch,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: path.join(home, "home"),
      OMEGA_HOME: path.join(home, "omega-home"),
      OMEGA_BRAIN_DIR: path.join(home, "brain"),
      OMEGA_OFFLINE: "1",
      OMEGA_NO_UPDATE_CHECK: "1",
      FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9",
      NO_COLOR: "1",
      NODE_NO_WARNINGS: "1"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { err += chunk; });
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, out, err };
}

/** Writes the blueprint with the `no-ticket-ids` node's config changed by `edit`, and returns its path. */
function variant(name: string, edit: (config: Record<string, unknown>) => void): string {
  const copy = JSON.parse(JSON.stringify(blueprint)) as { nodes: BlueprintNode[] };
  const node = copy.nodes[nodeIndex]!;
  const config = { ...(node.config ?? {}) };
  edit(config);
  node.config = config;
  const file = path.join(scratch, `${name}.blueprint.json`);
  writeFileSync(file, `${JSON.stringify(copy, null, 2)}\n`, "utf8");
  return file;
}

const errorIssues = (run: CliRun): unknown[] =>
  (JSON.parse(run.out) as { issues: { severity: string }[] }).issues.filter((issue) => issue.severity === "error");

const UNCHECKED: readonly (readonly [string, (config: Record<string, unknown>) => void, string, string])[] = [
  ["pattern-42", (config) => { config.pattern = 42; }, "pattern", `${ERROR_PREFIX} checks nothing: builtin "pattern" needs a string pattern, and its pattern is 42.`],
  ["pattern-missing", (config) => { delete config.pattern; }, "pattern", `${ERROR_PREFIX} checks nothing: builtin "pattern" needs a string pattern, and it has none.`]
];

describe.skipIf(!existsSync(CLI))("omega blueprint validate and compile report a block guardrail node that checks nothing (built CLI, ruling 251)", () => {
  beforeAll(async () => {
    scratch = mkdtempSync(path.join(tmpdir(), "omega-blueprint-guardrail-check-"));
    writeFileSync(path.join(scratch, "omega.agent.json"), `${JSON.stringify(SPEC, null, 2)}\n`, "utf8");
    const generated = await omega(["blueprint", "from-spec", "--spec", "omega.agent.json", "--out", "omega.blueprint.json"]);
    expect(generated.code, generated.err).toBe(0);
    blueprint = JSON.parse(readFileSync(path.join(scratch, "omega.blueprint.json"), "utf8")) as { nodes: BlueprintNode[] };
    nodeIndex = blueprint.nodes.findIndex((node) => node.id === NODE);
    expect(blueprint.nodes[nodeIndex]?.config).toMatchObject({ builtin: "pattern", pattern: "\\bINT-\\d+\\b", severity: "block" });
  }, 120_000);

  afterAll(() => {
    if (scratch !== "") rmSync(scratch, { recursive: true, force: true });
  });

  it.each(UNCHECKED)("validate reports %s as an error, in text and --json, and exits 1", async (name, edit, field, message) => {
    const file = variant(name, edit);
    const text = await omega(["blueprint", "validate", file]);
    expect(text.code, text.err).toBe(1);
    expect(text.out).toContain("Compile: blocked");
    expect(text.out).toContain("Agent: not compiled");
    expect(text.out).toContain("Issues: 1 error(s)");
    expect(text.out).toContain(`- error $.nodes[${nodeIndex}].config.${field}: ${message}`);
    const json = await omega(["blueprint", "validate", file, "--json"]);
    expect(json.code, json.err).toBe(1);
    expect(JSON.parse(json.out)).toMatchObject({ action: "validate", ok: false, agentId: null, errors: 1 });
    expect(errorIssues(json)).toEqual([{ severity: "error", path: `$.nodes[${nodeIndex}].config.${field}`, message, nodeId: NODE }]);
  }, 120_000);

  it.each(UNCHECKED)("compile reports %s as an error, writes no spec and exits 1", async (name, edit, field, message) => {
    const file = variant(name, edit);
    const out = path.join(scratch, `${name}.agent.json`);
    const written = await omega(["blueprint", "compile", file, "--out", out]);
    expect(written.code, written.err).toBe(1);
    expect(existsSync(out)).toBe(false);
    expect(written.out).toContain("Compile: blocked");
    expect(written.out).toContain("Output: not written");
    expect(written.out).toContain(`- error $.nodes[${nodeIndex}].config.${field}: ${message}`);
    // Without --out, compile prints the errors, not a spec.
    const printed = await omega(["blueprint", "compile", file]);
    expect(printed.code, printed.err).toBe(1);
    expect(printed.out.startsWith("Blueprint: ")).toBe(true);
    expect(printed.out).toContain(`- error $.nodes[${nodeIndex}].config.${field}: ${message}`);
    const json = await omega(["blueprint", "compile", file, "--json"]);
    expect(json.code, json.err).toBe(1);
    expect(JSON.parse(json.out)).toMatchObject({ action: "compile", ok: false, agentId: null, errors: 1 });
    expect(errorIssues(json)).toEqual([{ severity: "error", path: `$.nodes[${nodeIndex}].config.${field}`, message, nodeId: NODE }]);
  }, 120_000);

  it("reports a builtin Omega does not know and a pattern that does not compile the same way", async () => {
    const cases = [
      ["builtin-typo", (config: Record<string, unknown>) => { config.builtin = "secret"; delete config.pattern; }, "builtin", `${ERROR_PREFIX} checks nothing: Omega does not know builtin "secret"; use "secrets", "pii" or "pattern".`],
      ["pattern-invalid", (config: Record<string, unknown>) => { config.pattern = "("; }, "pattern", `${ERROR_PREFIX} has a pattern that does not compile: Invalid regular expression: /(/u: Unterminated group.`]
    ] as const;
    for (const [name, edit, field, message] of cases) {
      const json = await omega(["blueprint", "validate", variant(name, edit), "--json"]);
      expect(json.code, json.err).toBe(1);
      expect(errorIssues(json)).toEqual([{ severity: "error", path: `$.nodes[${nodeIndex}].config.${field}`, message, nodeId: NODE }]);
    }
  }, 120_000);

  it("keeps a string pattern, secrets and pii ready with 0 errors, and the compiled string pattern blocks on omega run (controls)", async () => {
    const controls = [
      ["pattern-string", () => undefined],
      ["builtin-secrets", (config: Record<string, unknown>) => { config.builtin = "secrets"; delete config.pattern; }],
      ["builtin-pii", (config: Record<string, unknown>) => { config.builtin = "pii"; delete config.pattern; }]
    ] as const;
    for (const [name, edit] of controls) {
      const file = variant(name, edit);
      const text = await omega(["blueprint", "validate", file]);
      expect(text.code, text.err).toBe(0);
      expect(text.out).toContain("Compile: ready");
      expect(text.out).toContain("Issues: 0 error(s)");
      const out = path.join(scratch, `${name}.agent.json`);
      const compiled = await omega(["blueprint", "compile", file, "--out", out, "--json"]);
      expect(compiled.code, compiled.err).toBe(0);
      expect(JSON.parse(compiled.out)).toMatchObject({ ok: true, errors: 0 });
      expect(existsSync(out)).toBe(true);
    }
    const blocked = await omega(["run", "--spec", path.join(scratch, "pattern-string.agent.json"), "--input", "ticket INT-42 please"]);
    expect(blocked.code, blocked.err).toBe(0);
    expect(blocked.out).toContain(BLOCKED);
    const passed = await omega(["run", "--spec", path.join(scratch, "pattern-string.agent.json"), "--input", "hi"]);
    expect(passed.code, passed.err).toBe(0);
    expect(passed.out).toContain("Echo: hi");
  }, 180_000);

  it("leaves a warn node with no pattern and a block node with no builtin ready (the rule covers block nodes that name a builtin)", async () => {
    const outside = [
      ["warn-pattern-missing", (config: Record<string, unknown>) => { config.severity = "warn"; delete config.pattern; }],
      ["block-no-builtin", (config: Record<string, unknown>) => { delete config.builtin; delete config.pattern; }]
    ] as const;
    for (const [name, edit] of outside) {
      const json = await omega(["blueprint", "validate", variant(name, edit), "--json"]);
      expect(json.code, json.err).toBe(0);
      expect(JSON.parse(json.out)).toMatchObject({ ok: true, errors: 0 });
    }
  }, 120_000);

  it("leaves omega validate and omega run unchanged: the spec form fails on the schema, the intact spec runs", async () => {
    const spec42 = path.join(scratch, "pattern-42.spec.json");
    writeFileSync(spec42, JSON.stringify({ ...SPEC, guardrails: [SPEC.guardrails[0], { ...SPEC.guardrails[1], pattern: 42 }] }), "utf8");
    const validated = await omega(["validate", "--spec", spec42]);
    expect(validated.code).toBe(1);
    expect(`${validated.out}${validated.err}`).toContain("$.guardrails[1].pattern: must be a string.");
    const refused = await omega(["run", "--spec", spec42, "--input", "hi"]);
    expect(refused.code).toBe(1);
    expect(`${refused.out}${refused.err}`).toContain("$.guardrails[1].pattern: is required when builtin is pattern.");
    const ran = await omega(["run", "--spec", "omega.agent.json", "--input", "ticket INT-42 please"]);
    expect(ran.code, ran.err).toBe(0);
    expect(ran.out).toContain(BLOCKED);
  }, 120_000);

  it("says so in omega blueprint --help", async () => {
    const help = await omega(["blueprint", "--help"]);
    expect(help.code, help.err).toBe(0);
    const text = help.out.replace(/\s+/gu, " ");
    expect(text).toContain('Exits 1 on an error, such as a block guardrail node with a builtin but no working check: builtin "pattern" with no string pattern, a builtin Omega does not know, or a pattern that does not compile.');
    expect(text).toContain("On an error it writes no spec, prints the errors and exits 1.");
  }, 60_000);

  it("first run: omega init, then omega blueprint validate, then omega run on the fresh scaffold", async () => {
    const project = path.join(scratch, "fresh");
    const init = await omega(["init", project, "--model", "echo"]);
    expect(init.code, init.err).toBe(0);
    const validated = await omega(["blueprint", "validate", path.join(project, "omega.blueprint.json"), "--json"]);
    expect(validated.code, validated.err).toBe(0);
    expect(JSON.parse(validated.out)).toMatchObject({ ok: true, errors: 0 });
    const ran = await omega(["run", "--spec", path.join(project, "omega.agent.json"), "--input", "hello"]);
    expect(ran.code, ran.err).toBe(0);
    expect(ran.out).toContain("Echo: hello");
  }, 180_000);
});
