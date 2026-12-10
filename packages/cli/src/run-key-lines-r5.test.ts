import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultModelForVendor } from "./connect/backend.js";

// r5 key lines of `omega run --backend <vendor>`: the refused-key line names `omega provider check`, the no-key line speaks
// core's wording, `--debug` names the full vendor:model id, `omega provider check --help` has its own page, and the docs name
// the check. Real processes: the built CLI with a fresh HOME and a preload whose fetch answers 401 locally (no vendor call).

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const DOC = fileURLToPath(new URL("../../../docs/public-docs/help/troubleshooting/models-and-keys.md", import.meta.url));
const DOCS = "https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys";
const MISSING = `${DOCS}#no-api-key`;
const REFUSED = `${DOCS}#the-model-provider-refused-the-key-401-or-403`;
const HINT = "Run with --debug for the full error.";
const KEYS = { anthropic: "sk-ant-fake-r5-key-0000", openai: "sk-fake-r5-key-0000" } as const;
const VARS = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY" } as const;
const NAMES = { anthropic: "Anthropic", openai: "OpenAI" } as const;

const PRELOAD = `
globalThis.fetch = async () => new Response(JSON.stringify({ type: "error", error: { message: "invalid x-api-key", type: "authentication_error" } }), { status: 401, headers: { "content-type": "application/json" } });
`;

let scratch = "";
let preload = "";

beforeAll(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "omega-run-key-r5-"));
  preload = path.join(scratch, "fake-401-preload.mjs");
  writeFileSync(preload, PRELOAD);
  writeFileSync(path.join(scratch, "omega.agent.json"), `${JSON.stringify({ id: "walk", name: "Walk", instructions: "Say hello.", model: "echo" })}\n`);
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

async function omega(args: readonly string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const child = spawn(process.execPath, ["--import", preload, CLI, ...args], {
    cwd: scratch,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: path.join(home, "home"),
      OMEGA_HOME: path.join(home, "omega-home"),
      OMEGA_BRAIN_DIR: path.join(home, "brain"),
      OMEGA_NO_UPDATE_CHECK: "1",
      FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9",
      NO_COLOR: "1",
      NODE_NO_WARNINGS: "1",
      ...env
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, out, err };
}

const run = (vendor: "anthropic" | "openai", extra: readonly string[], env: Record<string, string> = {}) =>
  omega(["run", "--spec", "omega.agent.json", "--input", "hi", "--backend", vendor, ...extra], env);

const CASES = [
  ["anthropic", "claude-sonnet-4-6"],
  ["openai", "gpt-4o-mini"]
] as const;

describe("omega run on a refused key names the check", () => {
  it.each(CASES)("%s/%s: the plain line adds the Check it sentence before the hint", async (vendor, model) => {
    const { code, err } = await run(vendor, ["--model", model], { [VARS[vendor]]: KEYS[vendor] });
    expect(code, err).toBe(1);
    expect(err).toBe(
      `${NAMES[vendor]} refused the key (401: invalid x-api-key). Set ${VARS[vendor]} to a valid key and run again. See ${REFUSED}. Check it: \`omega provider check ${vendor}/${model} --live\`. ${HINT}\n`
    );
    expect(err).not.toContain(KEYS[vendor]);
  }, 120_000);

  it.each(["anthropic", "openai"] as const)("%s: without --model the Check it sentence names the vendor's default model", async (vendor) => {
    const model = defaultModelForVendor(vendor);
    const { code, err } = await run(vendor, [], { [VARS[vendor]]: KEYS[vendor] });
    expect(code, err).toBe(1);
    expect(err).toContain(`See ${REFUSED}. Check it: \`omega provider check ${vendor}/${model} --live\`. ${HINT}\n`);
    expect(err).not.toContain(KEYS[vendor]);
  }, 120_000);

  it.each(CASES)("%s/%s --debug: the Cause line names the vendor:model id", async (vendor, model) => {
    const { code, err } = await run(vendor, ["--model", model, "--debug"], { [VARS[vendor]]: KEYS[vendor] });
    expect(code, err).toBe(1);
    const cause = err.split("\n").find((line) => line.startsWith("Cause: "));
    expect(cause, err).toBeDefined();
    expect(cause!.startsWith(`Cause: Model provider ${vendor}:${model} failed: 401 {`), cause).toBe(true);
    expect(err).not.toContain(KEYS[vendor]);
  }, 120_000);
});

describe("omega run with no key speaks core's wording", () => {
  it.each(["anthropic", "openai"] as const)("%s: one plain line, no Provider unavailable prefix", async (vendor) => {
    const { code, out, err } = await run(vendor, []);
    expect(code, err).toBe(1);
    expect(out).toBe("");
    expect(err).toBe(`No API key for ${vendor}. Set ${VARS[vendor]} and run again. See ${MISSING}. ${HINT}\n`);
  }, 120_000);

  it.each(["anthropic", "openai"] as const)("%s --debug: the sentence, No request was sent., then Cause:", async (vendor) => {
    const { code, err } = await run(vendor, ["--debug"]);
    expect(code, err).toBe(1);
    const lines = err.split("\n");
    expect(lines[0]).toContain(`No API key for ${vendor}. Set ${VARS[vendor]} and run again. See ${MISSING}.`);
    expect(lines[0]).not.toContain(HINT);
    expect(lines[0]).not.toContain("Provider unavailable:");
    expect(lines[1]).toBe("No request was sent.");
    expect(lines[2]).toMatch(new RegExp(`^Cause: No ${vendor} credential found\\.`, "u"));
  }, 120_000);
});

describe("omega provider check --help", () => {
  it("prints its own page with a usage line for --live", async () => {
    const { code, out, err } = await omega(["provider", "check", "--help"]);
    expect(code, err).toBe(0);
    expect(out.startsWith("omega provider check\n"), out).toBe(true);
    expect(out).not.toContain("No separate usage line");
    const usage = out.split("\n").find((line) => line.startsWith("  omega provider check <vendor>/<model>"));
    expect(usage, out).toBeDefined();
    expect(usage).toContain("--live");
  }, 120_000);
});

describe("models-and-keys.md refused-key section", () => {
  it("names omega provider check with --live in its Fix", () => {
    const page = readFileSync(DOC, "utf8");
    const start = page.indexOf("\n## The model provider refused the key (401 or 403)\n");
    expect(start).toBeGreaterThanOrEqual(0);
    const next = page.indexOf("\n## ", start + 1);
    const section = page.slice(start, next === -1 ? undefined : next);
    expect(section).toContain("omega provider check");
    expect(section).toContain("--live");
  });
});
