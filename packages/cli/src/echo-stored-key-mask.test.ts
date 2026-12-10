import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { completionsCommand } from "./completions-command.js";
import { learnCommand } from "./learn-command.js";
import { osCommand } from "./os-command.js";
import { proofCommand } from "./proof-command.js";
import { pluginCommand } from "./plugin-command.js";
import { hubCommand } from "./hub/hub-command.js";
import { RegistryError, type RegistryClient } from "./hub/registry/client.js";
import { registryShow } from "./hub/registry/read.js";
import { parseHubRef, type HubRef } from "./hub/registry/refs.js";
import { runtimeAdapterCommand } from "./runtime-adapter-command.js";
import { execFileSync } from "node:child_process";

// Where a typed value is echoed back, a key saved
// only in the connect store (connect.json, never exported to the environment) is masked by its exact value, read as the
// line is written. A 32-hex key has no shape the redactor knows, so it printed whole. With HOME and OMEGA_HOME unset,
// or a connect.json that cannot be read, the echo is masked with the environment values and the shapes alone, and
// nothing throws.

const STORED_KEY = "3f2b8a8e6c1d4f7a9b2e0d4c5e6f7a8b";
const STORED_REFRESH = "9c4e1a7b3d5f2e8a6b0c4d1e7f3a9b5c";
const ENV_VALUE = "correct-horse-battery-staple";
const VARIABLES = ["HOME", "OMEGA_HOME", "OMEGA_PROFILE", "USERPROFILE", "OMEGA_TEST_SERVICE_TOKEN"] as const;
const STORE = {
  version: 1,
  tosAcknowledged: false,
  credentials: {
    mistral: { vendor: "mistral", authMode: "apiKey", secret: STORED_KEY },
    openai: { vendor: "openai", authMode: "oauth", secret: "an-access-token-of-some-length-0001", refreshToken: STORED_REFRESH }
  }
};

let saved: Record<string, string | undefined> = {};
const created: string[] = [];
const locked: string[] = [];
beforeEach(() => {
  saved = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of VARIABLES) delete process.env[name];
});
afterEach(async () => {
  for (const name of VARIABLES) {
    const value = saved[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const file of locked.splice(0)) await chmod(file, 0o600);
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

/** A fresh directory for OMEGA_HOME, with `store` written as its connect.json (text as given, an object as JSON). */
async function omegaHome(store?: unknown, mode = 0o600): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-echo-store-"));
  created.push(directory);
  if (store !== undefined) {
    const file = path.join(directory, "connect.json");
    await writeFile(file, typeof store === "string" ? store : JSON.stringify(store));
    await chmod(file, mode);
    if ((mode & 0o400) === 0) locked.push(file);
  }
  return directory;
}

async function learnEcho(typed: string): Promise<{ readonly code: number; readonly text: string }> {
  let text = "";
  const code = await learnCommand([typed], { stdout: { write(chunk: string) { text += chunk; } } });
  return { code, text };
}

async function pluginAddEcho(flag: string): Promise<{ readonly code: number; readonly text: string }> {
  let text = "";
  const code = await pluginCommand(["add", "./not-a-plugin", flag], { stdout: (chunk: string) => { text += chunk; } });
  return { code, text };
}

/** What `omega completions <typed>`, `omega completions install <typed>` and `omega os <typed>` write to standard error, with each exit code. */
async function stderrEchoes(typed: string): Promise<readonly { readonly code: number; readonly text: string }[]> {
  const results: { readonly code: number; readonly text: string }[] = [];
  const quiet = { write: (_chunk: string | Uint8Array) => true };
  for (const run of [
    (stderr: { write: (chunk: string | Uint8Array) => boolean }) => completionsCommand([typed], { stdout: quiet, stderr }),
    (stderr: { write: (chunk: string | Uint8Array) => boolean }) => completionsCommand(["install", typed], { stdout: quiet, stderr }),
    (stderr: { write: (chunk: string | Uint8Array) => boolean }) => osCommand([typed], { stdout: quiet, stderr })
  ]) {
    let text = "";
    const code = await run({ write: (chunk: string | Uint8Array) => { text += chunk.toString(); return true; } });
    results.push({ code, text });
  }
  return results;
}

describe("a key saved only in the connect store, typed where it does not belong", () => {
  it("is masked where learn and plugins add echo it back, the access key and the refresh token alike", async () => {
    process.env.OMEGA_HOME = await omegaHome(STORE);
    const learn = await learnEcho(STORED_KEY);
    expect(learn.code).toBe(2);
    expect(learn.text).toContain("Unknown learn subcommand: ");
    expect(learn.text).not.toContain(STORED_KEY);
    const plugin = await pluginAddEcho(`--${STORED_REFRESH}`);
    expect(plugin.code).toBe(2);
    expect(plugin.text).toContain("Nothing was installed: unknown flag(s) --");
    expect(plugin.text).not.toContain(STORED_REFRESH);
  });

  it("is masked where completions and os echo it on standard error", async () => {
    process.env.OMEGA_HOME = await omegaHome(STORE);
    const [shell, install, os] = await stderrEchoes(STORED_KEY);
    expect([shell!.code, install!.code, os!.code]).toEqual([2, 2, 1]);
    expect(shell!.text).toContain("Unknown shell: ");
    expect(install!.text).toContain("Unknown shell: ");
    expect(os!.text).toContain("Unknown os subcommand: ");
    for (const { text } of [shell!, install!, os!]) expect(text).not.toContain(STORED_KEY);
  });

  it("is masked in a --json error object before it is serialized", async () => {
    process.env.OMEGA_HOME = await omegaHome(STORE);
    const receipt = path.join(process.env.OMEGA_HOME, "receipt.json");
    // core's receipt parser quotes an unsupported protocol in its error: "Unsupported proof receipt protocol: <value>."
    await writeFile(receipt, JSON.stringify({ protocol: STORED_KEY }));
    let text = "";
    expect(await proofCommand(["summary", "--receipt", receipt, "--json"], { stdout: { write(chunk: string) { text += chunk; } } })).toBe(1);
    const output = JSON.parse(text) as { readonly action: string; readonly error: string };
    expect(output.action).toBe("proof.summary");
    expect(output.error).toContain("Unsupported proof receipt protocol: ");
    expect(output.error).not.toContain(STORED_KEY);
  });

  it("is masked though connect.json is group-readable: the echo only masks with it", async () => {
    process.env.OMEGA_HOME = await omegaHome(STORE, 0o644);
    const learn = await learnEcho(STORED_KEY);
    expect(learn.text).toContain("Unknown learn subcommand: ");
    expect(learn.text).not.toContain(STORED_KEY);
  });

  it("leaves a saved value under 16 characters to the other rules (fi-security R-VAL floor)", async () => {
    process.env.OMEGA_HOME = await omegaHome({ version: 1, tosAcknowledged: false, credentials: { lmstudio: { vendor: "lmstudio", authMode: "apiKey", secret: "lm-studio" } } });
    const learn = await learnEcho("lm-studio");
    expect(learn.text).toContain("Unknown learn subcommand: lm-studio\n");
  });
});

describe("with no connect store to read, an echo is masked with the environment values and the shapes alone", () => {
  it("HOME and OMEGA_HOME unset: no store is looked for, and nothing throws", async () => {
    process.env.OMEGA_TEST_SERVICE_TOKEN = ENV_VALUE;
    const learn = await learnEcho(ENV_VALUE);
    expect(learn.code).toBe(2);
    expect(learn.text).toContain("Unknown learn subcommand: ");
    expect(learn.text).not.toContain(ENV_VALUE);
    const plugin = await pluginAddEcho(`--${ENV_VALUE}`);
    expect(plugin.code).toBe(2);
    expect(plugin.text).not.toContain(ENV_VALUE);
  });

  it("a connect.json that cannot be read (a directory, not JSON, or no read permission) adds nothing, and nothing throws", async () => {
    process.env.OMEGA_TEST_SERVICE_TOKEN = ENV_VALUE;
    const asDirectory = await omegaHome();
    await mkdir(path.join(asDirectory, "connect.json"));
    const homes = [asDirectory, await omegaHome("{ not json")];
    // A file with no read permission is unreadable only for a user other than root.
    if (process.getuid?.() !== 0) homes.push(await omegaHome(STORE, 0o000));
    for (const home of homes) {
      process.env.OMEGA_HOME = home;
      const learn = await learnEcho(ENV_VALUE);
      expect(learn.code, home).toBe(2);
      expect(learn.text, home).toContain("Unknown learn subcommand: ");
      expect(learn.text, home).not.toContain(ENV_VALUE);
    }
  });
});

describe("fw107b r7: --json not-found answers, the Hub registry and a bounded store read", () => {
  it("masks the stored key in the id of a --json not-found answer, and keeps the JSON shape", async () => {
    const home = await omegaHome(STORE);
    process.env.OMEGA_HOME = home;
    let proof = "";
    expect(await proofCommand(["get", STORED_KEY, "--store", path.join(home, "proofs.json"), "--json"], { stdout: { write(chunk: string) { proof += chunk; } } })).toBe(1);
    const proofJson = JSON.parse(proof) as { readonly action: string; readonly id: string; readonly found: boolean };
    expect(proofJson).toMatchObject({ action: "proof.get", found: false });
    expect(typeof proofJson.id).toBe("string");
    expect(proof).not.toContain(STORED_KEY);
    let adapter = "";
    expect(await runtimeAdapterCommand(["get", STORED_KEY, "--store", path.join(home, "adapters.json"), "--json"], { stdout: { write(chunk: string) { adapter += chunk; return true; } }, stderr: { write: () => true } })).toBe(1);
    expect(JSON.parse(adapter)).toMatchObject({ action: "runtime-adapter.get", found: false });
    expect(adapter).not.toContain(STORED_KEY);
  });

  it("masks it where the Hub registry refuses a reference and where a registry error is relayed", async () => {
    process.env.OMEGA_HOME = await omegaHome(STORE);
    let refused = "";
    const code = await hubCommand(["show", STORED_KEY, "--registry", "https://hub.example.invalid"], {
      stdout: (text: string) => { refused += text; },
      env: { OMEGA_HOME: process.env.OMEGA_HOME },
      fetch: (async () => { throw new Error("no network in this test"); }) as typeof fetch
    });
    expect(code).toBe(2);
    expect(refused).toContain("name a registry entry as");
    expect(refused).not.toContain(STORED_KEY);
    // A registry error that quotes the key, relayed by resolveVersion's refusal: offline, a client that only throws.
    const client = {
      registry: "https://hub.example.invalid",
      identified: false,
      json: async () => {
        throw new RegistryError(400, "bad_request", `the registry could not read ${STORED_KEY}`);
      }
    } as unknown as RegistryClient;
    let relayed = "";
    expect(await registryShow(client, parseHubRef("hub:acme/tool") as HubRef, false, (text: string) => { relayed += text; })).toBe(1);
    expect(relayed).toContain("the registry could not read ");
    expect(relayed).not.toContain(STORED_KEY);
  });

  it("does not read a connect.json larger than 1 MiB, and does not block on one that is a FIFO (SEC-R6-05)", async () => {
    process.env.OMEGA_TEST_SERVICE_TOKEN = ENV_VALUE;
    const large = await omegaHome(`${JSON.stringify(STORE)}${" ".repeat(1024 * 1024)}`);
    process.env.OMEGA_HOME = large;
    const learnedLarge = await learnEcho(STORED_KEY);
    expect(learnedLarge.code).toBe(2);
    expect(learnedLarge.text).not.toContain(STORED_KEY); expect(learnedLarge.text).toContain("[redacted]"); // too large to read is unreadable: a candidate run fails closed, never printed
    if (process.platform !== "win32") {
      const fifoHome = await omegaHome();
      execFileSync("mkfifo", [path.join(fifoHome, "connect.json")]);
      process.env.OMEGA_HOME = fifoHome;
      const learned = await learnEcho(ENV_VALUE);
      expect(learned.code).toBe(2);
      expect(learned.text).not.toContain(ENV_VALUE);
    }
  });

  it("reads a changed connect.json again: a key saved later is masked too", async () => {
    const home = await omegaHome(STORE);
    process.env.OMEGA_HOME = home;
    expect((await learnEcho(STORED_KEY)).text).not.toContain(STORED_KEY);
    const later = "5e0b7c2a9d4f1e3b8a6c0d2e4f7a9b1c";
    await writeFile(path.join(home, "connect.json"), JSON.stringify({ ...STORE, credentials: { ...STORE.credentials, groq: { vendor: "groq", authMode: "apiKey", secret: later } } }));
    expect((await learnEcho(later)).text).not.toContain(later);
  });
});

