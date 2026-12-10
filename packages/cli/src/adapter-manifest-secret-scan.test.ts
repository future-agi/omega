import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findLiteralSecretsInAdapterManifest } from "./adapter-manifest-secret-scan.js";

vi.setConfig({ testTimeout: 60_000 });

// Built at runtime so no literal credential shape sits in the source.
const OPENAI_SHAPED = ["sk", "proj", "x".repeat(24)].join("-");
const PLAIN = "correct-horse-battery-staple";
// A random-looking credential with no secret name before it and no provider shape (built at runtime).
const OPAQUE = ["Zk3pQ9vLm2", "XeR7tYb4Nc", "W8uAh5Jd"].join("");

describe("findLiteralSecretsInAdapterManifest", () => {
  it("names a value after a secret-named flag, without the value", () => {
    const findings = findLiteralSecretsInAdapterManifest({ args: ["-e", "run()", "--api-key", PLAIN] });
    expect(findings).toEqual(["args[3] (the value of --api-key)"]);
    expect(findings.join(" ")).not.toContain(PLAIN);
  });

  it("names --flag=value and KEY=value assignments", () => {
    expect(findLiteralSecretsInAdapterManifest({ args: ["--token=abc123", "API_KEY=abc123", "MODE=fast"] })).toEqual([
      "args[0] (--token=…)",
      "args[1] (API_KEY=…)"
    ]);
  });

  it("names a secret-named metadata field with a literal value", () => {
    expect(findLiteralSecretsInAdapterManifest({ metadata: { owner: "ops", auth: { apiToken: PLAIN } } })).toEqual([
      "metadata.auth.apiToken"
    ]);
  });

  it("names a value shaped like a provider key wherever it is", () => {
    expect(findLiteralSecretsInAdapterManifest({ args: ["--model", "gpt", `--header=x:${OPENAI_SHAPED}`] })).toEqual([
      "args[2] (looks like secret.openai-key)"
    ]);
  });

  it("passes references to secrets: refs, env names, files and flags without a value", () => {
    expect(findLiteralSecretsInAdapterManifest({
      args: ["--api-key-env", "OPENAI_API_KEY", "--token-file", "/run/secrets/token", "--api-key", "--verbose", "TOKEN_PATH=/tmp/t"],
      envVarRefs: ["API_KEY"],
      secretRefs: ["OPENAI_API_KEY"],
      metadata: { apiKeyRef: "env:OPENAI_API_KEY", credentialRefs: ["vault:a"], tokenizer: "cl100k" }
    })).toEqual([]);
  });
});

describe("names that are not secrets, and places a caller lets through", () => {
  it("a number after a count-like secret-named flag or field is a setting, not a secret", () => {
    expect(findLiteralSecretsInAdapterManifest({
      args: ["--token-budget", "5000", "--token-limit=8000", "--max-token", "10", "TOKEN_TTL=3600"],
      metadata: { tokenBudget: 5000, passwordMinLength: "12", secretRotationDays: 30 }
    })).toEqual([]);
  });

  it("a count-like name with a value that is not a number is still refused", () => {
    expect(findLiteralSecretsInAdapterManifest({ args: ["--token-limit", PLAIN], metadata: { tokenBudget: PLAIN } })).toEqual([
      "args[1] (the value of --token-limit)",
      "metadata.tokenBudget"
    ]);
  });

  it("a secret read from stdin, a descriptor, a command or a helper is a reference, so the next word is not its value", () => {
    expect(findLiteralSecretsInAdapterManifest({
      args: ["login", "--password-stdin", "registry.example.com", "--password-fd", "3", "--credential-helper", "osxkeychain", "--password-command", "pass show ci"]
    })).toEqual([]);
  });

  it("allow names places to let through; the other findings stay", () => {
    const manifest = { args: ["--api-key", PLAIN], metadata: { apiToken: PLAIN } };
    expect(findLiteralSecretsInAdapterManifest(manifest, { allow: ["args[1]"] })).toEqual(["metadata.apiToken"]);
    expect(findLiteralSecretsInAdapterManifest(manifest, { allow: ["args[1]", "metadata.apiToken"] })).toEqual([]);
  });
});

describe("an opaque high-entropy literal in args is a secret even with no name or shape", () => {
  it("names a random-looking value in args by place, never by value", () => {
    const findings = findLiteralSecretsInAdapterManifest({ args: ["--run", OPAQUE] });
    expect(findings).toEqual(["args[1] (looks like a high-entropy literal)"]);
    expect(findings.join(" ")).not.toContain(OPAQUE);
  });

  it("names a bare positional value and a --flag=value assignment with a neutral name", () => {
    expect(findLiteralSecretsInAdapterManifest({ args: [OPAQUE, `--session=${OPAQUE}`] })).toEqual([
      "args[0] (looks like a high-entropy literal)",
      "args[1] (looks like a high-entropy literal)"
    ]);
  });

  it("leaves ordinary arguments alone: model ids, paths, digests, uuids, urls, words, names of env vars", () => {
    expect(findLiteralSecretsInAdapterManifest({
      args: [
        "--model", "claude-sonnet-4-5-20250929",
        "/Volumes/work/ProjectAlpha/node_modules/.bin/tsx",
        "--sha", "9f7916dc29d60114f130572f87be3e8f65651875",
        "--id", "3f2504e0-4f89-11d3-9a0c-0305e82c3301",
        "https://example.com/Docs/Guide2",
        "@modelcontextprotocol/server-filesystem",
        "--api-key-env", "OPENAI_API_KEY",
        "process.stdout.write('ran')",
        "implementationStrategyOverride"
      ]
    })).toEqual([]);
  });

  it("allow names the place to let an opaque value through", () => {
    expect(findLiteralSecretsInAdapterManifest({ args: ["--run", OPAQUE] }, { allow: ["args[1]"] })).toEqual([]);
  });

  it("names a base64 token with = padding, alone and after a neutral name", () => {
    expect(findLiteralSecretsInAdapterManifest({ args: [`${OPAQUE}==`, `--session=${OPAQUE}=`] })).toEqual([
      "args[0] (looks like a high-entropy literal)",
      "args[1] (looks like a high-entropy literal)"
    ]);
  });

  it("names a random-looking value anywhere in metadata, by place, never by value", () => {
    const findings = findLiteralSecretsInAdapterManifest({ metadata: { note: OPAQUE, nested: { list: ["ok", `${OPAQUE}=`] } } });
    expect(findings).toEqual([
      "metadata.note (looks like a high-entropy literal)",
      "metadata.nested.list[1] (looks like a high-entropy literal)"
    ]);
    expect(findings.join(" ")).not.toContain(OPAQUE);
    expect(findLiteralSecretsInAdapterManifest({ metadata: { note: OPAQUE } }, { allow: ["metadata.note"] })).toEqual([]);
  });

  it("leaves code, slashed model ids, Windows paths, dotted names and CamelCase words alone", () => {
    const ordinary = [
      "process.stdin.resume();setTimeout(()=>{},60000);",
      "process.stdout.write(JSON.stringify({a:1}))",
      "Qwen/Qwen2.5-Coder-32B-Instruct",
      "meta-llama/Llama-3.1-8B-Instruct",
      "gemini-2.5-Pro-preview-05-06",
      "C:\\Users\\alice\\worker1\\run.js",
      "src/Workers/Agent2.ts",
      "org.Example.Worker2.MainClass",
      "CodexWorkerAdapter2Primary",
      "TestCase1ShouldPassQuickly",
      "NODE_OPTIONS=--max-old-space-size=4096",
      "Phi-3-Mini-4K-Instruct",
      "Llama-3-8B-Instruct-GGUF",
      "ABC-1234-Fix-Login-Bug-V2"
    ];
    expect(findLiteralSecretsInAdapterManifest({ args: ["-e", ...ordinary], metadata: { examples: ordinary } })).toEqual([]);
  });
});

describe("the adapter store refuses a manifest that carries a literal secret", () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-adapter-secret-scan-"));
  });
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  async function quiet(args: string[]): Promise<{ code?: number; error?: unknown }> {
    const { delegatedWork } = await import("./index.js");
    const originalWrite = process.stdout.write;
    process.stdout.write = ((): boolean => true) as typeof process.stdout.write;
    try {
      return { code: await delegatedWork(args) };
    } catch (error) {
      return { error };
    } finally {
      process.stdout.write = originalWrite;
    }
  }

  async function writeManifest(extra: Record<string, unknown>): Promise<string> {
    const manifestPath = path.join(tmp, "adapter.json");
    await writeFile(manifestPath, `${JSON.stringify({
      adapterId: "code-worker:literal-secret",
      createdAt: "2026-10-01T00:00:00.000Z",
      name: "Literal Secret Worker",
      command: process.execPath,
      args: ["-e", "process.stdout.write('ran')"],
      taskDelivery: "stdin",
      roles: ["implementer"],
      capabilityRefs: ["code_edit"],
      ...extra
    }, null, 2)}\n`, "utf8");
    return manifestPath;
  }

  const stores = () => ({
    adapterStorePath: path.join(tmp, "adapters.json"),
    storeArgs: [
      "--adapter-store", path.join(tmp, "adapters.json"),
      "--mailbox-store", path.join(tmp, "mailboxes.json"),
      "--store", path.join(tmp, "delegated-work.json"),
      "--subagent-session-store", path.join(tmp, "subagent-sessions.json")
    ]
  });

  it("code-worker-admit refuses it without --redaction-secret, and saves or runs nothing", async () => {
    const manifestPath = await writeManifest({ args: ["-e", "process.stdout.write('ran')", "--api-key", PLAIN] });
    const { adapterStorePath, storeArgs } = stores();
    const result = await quiet(["code-worker-admit", manifestPath, "--task", "Admit this worker.", ...storeArgs, "--json"]);
    expect(String(result.error)).toMatch(/carries a literal secret \(args\[3\] \(the value of --api-key\)\); nothing was saved/);
    expect(String(result.error)).not.toContain(PLAIN);
    expect(existsSync(adapterStorePath)).toBe(false);
    expect(existsSync(path.join(tmp, "subagent-sessions.json"))).toBe(false);
  });

  it("code-worker-admit refuses an opaque literal in args with no name or shape, and saves nothing", async () => {
    const manifestPath = await writeManifest({ args: ["-e", "process.stdout.write('ran')", "--run", OPAQUE] });
    const { adapterStorePath, storeArgs } = stores();
    const result = await quiet(["code-worker-admit", manifestPath, "--task", "Admit this worker.", ...storeArgs, "--json"]);
    expect(String(result.error)).toMatch(/carries a literal secret \(args\[3\] \(looks like a high-entropy literal\)\); nothing was saved/);
    expect(String(result.error)).not.toContain(OPAQUE);
    expect(existsSync(adapterStorePath)).toBe(false);
  });

  it("adapter-save refuses an opaque literal in args, and --allow-literal args[3] saves it", async () => {
    const manifestPath = await writeManifest({ args: ["-e", "process.stdout.write('ran')", "--run", OPAQUE] });
    const { adapterStorePath } = stores();
    const refused = await quiet(["adapter-save", manifestPath, "--adapter-store", adapterStorePath, "--json"]);
    expect(String(refused.error)).toContain("--allow-literal args[3]");
    expect(existsSync(adapterStorePath)).toBe(false);
    const saved = await quiet(["adapter-save", "--allow-literal", "args[3]", manifestPath, "--adapter-store", adapterStorePath, "--json"]);
    expect(saved).toEqual({ code: 0 });
  });

  it("adapter-save refuses an opaque literal in metadata, and --allow-literal metadata.note saves it", async () => {
    const manifestPath = await writeManifest({ metadata: { note: OPAQUE } });
    const { adapterStorePath } = stores();
    const refused = await quiet(["adapter-save", manifestPath, "--adapter-store", adapterStorePath, "--json"]);
    expect(String(refused.error)).toMatch(/carries a literal secret \(metadata\.note \(looks like a high-entropy literal\)\); nothing was saved/);
    expect(String(refused.error)).not.toContain(OPAQUE);
    expect(existsSync(adapterStorePath)).toBe(false);
    const saved = await quiet(["adapter-save", "--allow-literal", "metadata.note", manifestPath, "--adapter-store", adapterStorePath, "--json"]);
    expect(saved).toEqual({ code: 0 });
  });

  it("adapter-save refuses a secret in metadata", async () => {
    const manifestPath = await writeManifest({ metadata: { apiToken: PLAIN } });
    const { adapterStorePath } = stores();
    const result = await quiet(["adapter-save", manifestPath, "--adapter-store", adapterStorePath, "--json"]);
    expect(String(result.error)).toMatch(/carries a literal secret \(metadata\.apiToken\); nothing was saved/);
    expect(existsSync(adapterStorePath) ? await readFile(adapterStorePath, "utf8") : "").not.toContain(PLAIN);
  });

  it("the refusal names the --allow-literal escape, and adapter-save --allow-literal <place> saves it", async () => {
    const manifestPath = await writeManifest({ metadata: { sessionToken: "public-demo-session" } });
    const { adapterStorePath } = stores();
    const refused = await quiet(["adapter-save", manifestPath, "--adapter-store", adapterStorePath, "--json"]);
    expect(String(refused.error)).toContain("--allow-literal metadata.sessionToken");
    const saved = await quiet(["adapter-save", "--allow-literal", "metadata.sessionToken", manifestPath, "--adapter-store", adapterStorePath, "--json"]);
    expect(saved).toEqual({ code: 0 });
    expect(existsSync(adapterStorePath)).toBe(true);
  });

  it("code-worker-admit --allow-literal <place> is a value flag: the manifest path after it is still found", async () => {
    const manifestPath = await writeManifest({ metadata: { sessionToken: "public-demo-session" } });
    const { adapterStorePath, storeArgs } = stores();
    const result = await quiet(["code-worker-admit", "--allow-literal", "metadata.sessionToken", manifestPath, "--task", "Admit this worker.", ...storeArgs, "--json"]);
    expect(result.error).toBeUndefined();
    expect(result.code).toBe(0);
    expect(existsSync(adapterStorePath)).toBe(true);
  });

  it("a manifest that names its secrets by reference is saved", async () => {
    const manifestPath = await writeManifest({
      args: ["-e", "process.stdout.write('ran')", "--api-key-env", "OPENAI_API_KEY"],
      envVarRefs: ["OPENAI_API_KEY"],
      metadata: { apiKeyRef: "env:OPENAI_API_KEY" }
    });
    const { adapterStorePath } = stores();
    const result = await quiet(["adapter-save", manifestPath, "--adapter-store", adapterStorePath, "--json"]);
    expect(result).toEqual({ code: 0 });
    expect(existsSync(adapterStorePath)).toBe(true);
  });
});
