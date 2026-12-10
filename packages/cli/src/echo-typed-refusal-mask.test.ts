import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as cliMain from "./cli-main.js";
import { RegistryError, type RegistryClient } from "./hub/registry/client.js";
import { registryShow } from "./hub/registry/read.js";
import { parseHubRef, type HubRef } from "./hub/registry/refs.js";
import { pluginCommand } from "./plugin-command.js";

// fw107b r8 (the r7 review, both lenses): a key saved only in connect.json, typed where a path, id or name belongs, was
// still printed whole by refusals the r7 census missed: a JSON field of a refusal (mcp remove --json, proof validate
// and summary --json), the typed path in front of a masked error (attribute, experiment, skill verify), "No plugin
// named", personal status/stop, and the Hub's 404 and 410 refusals. Each now passes the echo mask.

// Two synthetic 32-hex keys (not credentials): the second starts with a letter, so it is a valid Hub entry name.
const KEY = "3f2b8a8e6c1d4f7a9b2e0d4c5e6f7a8b";
const KEY_NAME = "e3f2b8a8e6c1d4f7a9b2e0d4c5e6f7a8";
const VARIABLES = ["HOME", "OMEGA_HOME", "OMEGA_PROFILE", "USERPROFILE"] as const;
const runMain = (cliMain as unknown as { readonly runMain: (args: readonly string[]) => Promise<void> }).runMain;

let saved: Record<string, string | undefined> = {};
let home = "";
beforeEach(async () => {
  saved = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of VARIABLES) delete process.env[name];
  home = await mkdtemp(path.join(tmpdir(), "omega-typed-refusal-"));
  await writeFile(path.join(home, "connect.json"), JSON.stringify({
    version: 1,
    tosAcknowledged: false,
    credentials: {
      mistral: { vendor: "mistral", authMode: "apiKey", secret: KEY },
      groq: { vendor: "groq", authMode: "apiKey", secret: KEY_NAME }
    }
  }), { mode: 0o600 });
  process.env.OMEGA_HOME = home;
});
afterEach(async () => {
  for (const name of VARIABLES) {
    const value = saved[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  process.exitCode = undefined;
  await rm(home, { recursive: true, force: true });
});

/** Everything `omega <args>` writes to standard output and standard error, through the bin's runMain. */
async function omega(args: readonly string[]): Promise<string> {
  const out = process.stdout.write;
  const err = process.stderr.write;
  let text = "";
  const record = ((chunk: unknown, ...rest: unknown[]): boolean => {
    text += String(chunk);
    (rest.find((part) => typeof part === "function") as (() => void) | undefined)?.();
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = record;
  process.stderr.write = record;
  try {
    await runMain(args).catch((error: unknown) => { text += `${error instanceof Error ? error.message : String(error)}\n`; });
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
  return text;
}

describe("a stored key typed where a path, id or name belongs is masked in every refusal", () => {
  it("mcp remove <key>, as text and as --json (SEC-FW107B-R7-02)", async () => {
    const text = await omega(["mcp", "remove", KEY]);
    expect(text).toContain("No MCP server '");
    expect(text).not.toContain(KEY);
    const json = await omega(["mcp", "remove", KEY, "--json"]);
    expect(JSON.parse(json.trim().split("\n").pop()!)).toMatchObject({ protocol: "omega-mcp-remove/v1", removed: false });
    expect(json).not.toContain(KEY);
  });

  it("proof validate and summary --json name the invalid receipt's path masked (SEC-FW107B-R7-02)", async () => {
    const receipt = path.join(home, `${KEY}.json`);
    await writeFile(receipt, JSON.stringify({ protocol: "not-a-receipt" }));
    for (const command of ["validate", "summary"]) {
      const json = await omega(["proof", command, receipt, "--json"]);
      expect(json, command).toContain('"receiptPath"');
      expect(json, command).not.toContain(KEY);
    }
  });

  it("attribute, experiment run and skill verify mask the typed path in front of the error (SEC-FW107B-R7-03)", async () => {
    const missing = path.join(home, `${KEY}.json`);
    const attribute = await omega(["attribute", "--trace", missing]);
    expect(attribute).toContain("attribute: cannot read file '");
    expect(attribute).not.toContain(KEY);
    const experiment = await omega(["experiment", "run", "--goal", "probe", "--variants", missing]);
    expect(experiment).toContain("cannot read variants file '");
    expect(experiment).not.toContain(KEY);
    const skill = await omega(["skill", "verify", missing]);
    expect(skill).toContain("cannot read file '");
    expect(skill).not.toContain(KEY);
  });

  it("plugins inspect, enable, disable and remove mask the typed id (SEC-FW107B-R7-04)", async () => {
    for (const command of ["inspect", "enable", "disable", "remove", "verify"]) {
      let text = "";
      expect(await pluginCommand([command, KEY], { stdout: (chunk: string) => { text += chunk; }, env: { OMEGA_HOME: home } }), command).not.toBe(0);
      expect(text, command).toContain("No plugin named '");
      expect(text, command).not.toContain(KEY);
    }
  });

  it("personal status and stop mask the typed --state path (SEC-FW107B-R7-04)", async () => {
    const state = path.join(home, `${KEY}.json`);
    for (const command of ["status", "stop"]) {
      const text = await omega(["personal", command, "--state", state]);
      expect(text, command).toContain("No personal process found.");
      expect(text, command).not.toContain(KEY);
    }
  });

  it("the Hub's 404 and 410 refusals mask a stored key typed as an entry name (SEC-FW107B-R7-04)", async () => {
    for (const [status, body] of [[404, {}], [410, { tombstone: { category: "removed", at: "2026-10-31T00:00:00Z" } }]] as const) {
      const client = {
        registry: "https://hub.example.invalid",
        identified: false,
        json: async () => { throw new RegistryError(status, "not_found", "gone", "", body); }
      } as unknown as RegistryClient;
      let text = "";
      expect(await registryShow(client, parseHubRef(`hub:acme/${KEY_NAME}`) as HubRef, false, (chunk: string) => { text += chunk; })).not.toBe(0);
      expect(text.length, String(status)).toBeGreaterThan(0);
      expect(text, String(status)).not.toContain(KEY_NAME);
    }
  });
});
