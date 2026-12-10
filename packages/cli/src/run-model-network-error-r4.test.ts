import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { modelErrorDebugView, modelKeyRefusalSentence } from "./model-network-error.js";

// The refused-key line `omega run` prints, beside the one the library (the SDK) gives for the same vendor reply: the
// vendor's reason is cut at a word and not inside a link, a key fragment the vendor echoes is masked the same way in
// both, and `--debug` labels the vendor's reply `Cause:` and leaves out `dispatched: false`. Real processes: the built
// CLI, and core's runAgent in a child, each with a fresh HOME and a preload whose fetch answers 401 locally.

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const CORE = pathToFileURL(fileURLToPath(new URL("../../core/dist/index.js", import.meta.url))).href;
const KEY = "sk-fake-r4-parity-key-0000";
const ECHO = "Incorrect API key provided: sk-fake-************************0000. You can find your API key at https://platform.openai.com/account/api-keys.";
const LONG = "Incorrect API key provided for this organization and project. You can find your API key at https://platform.openai.com/account/api-keys.";
const WORDS = "The API key you sent belongs to a project that was archived by an administrator of the organization, so requests that use it are refused until the project is restored.";

const PRELOAD = `
globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: process.env.FAKE_REASON, type: "invalid_request_error", param: null, code: "invalid_api_key" } }), { status: 401, headers: { "content-type": "application/json" } });
`;
const SDK = `
import { runAgent } from ${JSON.stringify(CORE)};
try {
  await runAgent({ name: "Parity", instructions: "Say hello.", model: "openai:gpt-4o-mini" }, "hi");
  console.error("no error");
} catch (error) {
  console.error(error.message);
}
`;

let scratch = "";
let preload = "";
let sdk = "";

beforeAll(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "omega-run-key-r4-"));
  preload = path.join(scratch, "fake-401-preload.mjs");
  sdk = path.join(scratch, "sdk-run.mjs");
  writeFileSync(preload, PRELOAD);
  writeFileSync(sdk, SDK);
  writeFileSync(path.join(scratch, "omega.agent.json"), `${JSON.stringify({ id: "walk", name: "Walk", instructions: "Say hello.", model: "echo" })}\n`);
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

async function spawnNode(args: readonly string[], reason: string): Promise<{ code: number | null; err: string }> {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const child = spawn(process.execPath, ["--import", preload, ...args], {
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
      OPENAI_API_KEY: KEY,
      FAKE_REASON: reason
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let err = "";
  child.stdout.resume();
  child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, err };
}

const cli = (reason: string, extra: readonly string[] = []) =>
  spawnNode([CLI, "run", "--spec", "omega.agent.json", "--input", "hi", "--backend", "openai", "--model", "gpt-4o-mini", ...extra], reason);
const library = (reason: string) => spawnNode([sdk], reason);
const reasonOf = (text: string): string | undefined => /OpenAI refused the key \((401(?:: [^\n]*?)?)\)\. Set OPENAI_API_KEY/u.exec(text)?.[1];

describe("omega run and the library print the same refused-key reason", () => {
  it.each([
    ["a key fragment the vendor echoes", ECHO, "401: Incorrect API key provided: [redacted] You can find your API key at https://platform.openai.com/account/api-keys"],
    ["a reason whose cut would fall inside its link", LONG, "401: Incorrect API key provided for this organization and project. You can find your API key at…"],
    ["a reason cut between words", WORDS, "401: The API key you sent belongs to a project that was archived by an administrator of the organization, so requests that…"]
  ])("%s", async (_name, reason, expected) => {
    const [run, sdkRun] = await Promise.all([cli(reason), library(reason)]);
    expect(run.code, run.err).toBe(1);
    expect(reasonOf(run.err), run.err).toBe(expected);
    expect(reasonOf(sdkRun.err), sdkRun.err).toBe(expected);
    expect(run.err).not.toContain("****");
    expect(run.err).not.toContain(KEY);
    expect(sdkRun.err).not.toContain(KEY);
  }, 120_000);
});

describe("omega run --debug on a refused key", () => {
  it("leads with the plain line as the error, then the status, then the vendor's reply as Cause:", async () => {
    const run = await cli(ECHO, ["--debug"]);
    expect(run.code, run.err).toBe(1);
    const lines = run.err.split("\n");
    expect(lines[0]).toMatch(/^ModelProviderHttpError: OpenAI refused the key \(401: Incorrect API key provided: \[redacted\] You can find your API key at https:\/\/platform\.openai\.com\/account\/api-keys\)\. /u);
    expect(lines[1]).toBe("HTTP status: 401");
    const cause = lines.findIndex((line) => line.startsWith("Cause: Model provider openai:gpt-4o-mini failed: 401 {"));
    const stack = lines.indexOf("Stack:");
    expect(cause, run.err).toBeGreaterThan(1);
    expect(stack, run.err).toBeGreaterThan(cause);
    expect(lines.filter((line) => line.startsWith("ModelProviderHttpError:"))).toHaveLength(1);
    // The vendor's reply is masked as the library masks it: the echoed fragment reads [redacted], with no suffix.
    expect(lines[cause]).toContain('"message":"Incorrect API key provided: [redacted] You can find your API key at https://platform.openai.com/account/api-keys."');
    expect(run.err).not.toContain("****");
    expect(run.err).not.toContain(KEY);
  }, 120_000);
});

describe("modelErrorDebugView", () => {
  it("says no request was sent once, without a dispatched: false line, and leaves the error's metadata as it was", () => {
    const error = Object.assign(new Error("No API key for anthropic. Set ANTHROPIC_API_KEY and run again."), { name: "ModelProviderHttpError", metadata: { dispatched: false } });
    const lines = modelErrorDebugView(error, error.message).split("\n");
    expect(lines.slice(0, 2)).toEqual(["ModelProviderHttpError: No API key for anthropic. Set ANTHROPIC_API_KEY and run again.", "No request was sent."]);
    expect(lines.some((line) => line.startsWith("dispatched"))).toBe(false);
    expect(error.metadata.dispatched).toBe(false);
  });

  it("puts the provider's message under Cause: when the plain line is the refused-key sentence", () => {
    const message = `Model provider gpt-4o failed: 401 ${JSON.stringify({ error: { message: "invalid key" } })}`;
    const error = Object.assign(new Error(message), { name: "ModelProviderHttpError", status: 401 });
    const sentence = modelKeyRefusalSentence(error, "openai");
    expect(sentence).toMatch(/^OpenAI refused the key \(401: invalid key\)\./u);
    const lines = modelErrorDebugView(error, sentence!).split("\n");
    expect(lines.slice(0, 3)).toEqual([`ModelProviderHttpError: ${sentence}`, "HTTP status: 401", `Cause: ${message}`]);
    expect(error.message).toBe(message);
  });
});
