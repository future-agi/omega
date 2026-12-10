import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentBuilderFirstRunProof } from "@omega/core";
import { firstRunCommand, type FirstRunStatusResult } from "./first-run-command.js";
import { initCommand } from "./init-command.js";
import { nativeCredentialForInit } from "./first-run-checks.js";

const io = { stdout: { write() {} }, stderr: { write() {} }, pnpmVersion: () => "10.12.1" };
const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-init-model-"));
  roots.push(root);
  return root;
}

function forbidNetwork() {
  const fetch = vi.fn(() => { throw new Error("init must not call a model"); });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("init model routing", () => {
  it("generates OpenAI startup using the native factory and vendor key, not a gateway", async () => {
    const fetch = forbidNetwork();
    const target = path.join(await temporaryRoot(), "openai-agent");
    expect(await initCommand([target, "--model", "openai:gpt-4o-mini", "--sandbox", "none"], io)).toBe(0);

    // Inspect only: importing the generated app would run the agent and bill the vendor.
    const source = await readFile(path.join(target, "quickstart.ts"), "utf8");
    const env = await readFile(path.join(target, ".env.example"), "utf8");
    const agent = JSON.parse(await readFile(path.join(target, "omega.agent.json"), "utf8"));
    expect(source).toContain('createProviderFromModel("openai:gpt-4o-mini")');
    expect(source.split("\n")[0]).toContain("createProviderFromModel");
    expect(source).not.toContain("gatewayModel");
    expect(source).not.toContain("OMEGA_MODEL");
    expect(env).toMatch(/^OPENAI_API_KEY=$/m);
    expect(env).not.toContain("OMEGA_MODEL");
    expect(env).not.toContain("models.example");
    expect(agent.model).toBe("openai:gpt-4o-mini");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["anthropic:claude-sonnet-4-6", "ANTHROPIC_API_KEY"],
    ["google:gemini-3.5-flash", "GEMINI_API_KEY"],
    ["together:meta-llama/Llama-3.3-70B-Instruct-Turbo", "TOGETHER_API_KEY"],
    ["cohere:command-a-03-2025", "COHERE_API_KEY"],
    ["azure:my-deployment", "AZURE_OPENAI_ENDPOINT"],
    ["vertex:gemini-3.5-flash", "OMEGA_VERTEX_CREDS"],
    ["bedrock:amazon.nova-micro-v1:0", "AWS_BEARER_TOKEN_BEDROCK"],
    ["ollama:llama3.2", "OLLAMA_HOST"]
  ])("keeps %s on the existing factory and lists %s without credentials", async (model, variable) => {
    const fetch = forbidNetwork();
    const target = path.join(await temporaryRoot(), "native-agent");
    expect(await initCommand([target, `--model=${model}`, "--sandbox", "none"], io)).toBe(0);
    const source = await readFile(path.join(target, "quickstart.ts"), "utf8");
    const env = await readFile(path.join(target, ".env.example"), "utf8");
    expect(source).toContain(`createProviderFromModel(${JSON.stringify(model)})`);
    expect(source).not.toContain("gatewayModel");
    expect(env).toContain(`${variable}=`);
    expect(env).not.toContain("OMEGA_MODEL");
    expect(env).not.toContain("models.example");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["gpt-4o-mini", "gateway", "unknown-vendor:model", "openai:", ":gpt-4o-mini", "openai: "])(
    "refuses %j before creating a target directory",
    async (model) => {
      const fetch = forbidNetwork();
      const root = await temporaryRoot();
      const target = path.join(root, "not-created");
      const error = await initCommand([target, "--model", model, "--sandbox", "none"], io).then(
        () => undefined,
        (reason: unknown) => reason
      );
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain("echo");
      expect(message).toContain("native vendor:model");
      expect(message).toContain("custom gateway");
      expect(message).toContain("gatewayModel");
      expect(message).toMatch(/Nothing was written\.$/);
      expect(await readdir(root)).toEqual([]);
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it("refuses an unsupported model even with force and preserves an existing project", async () => {
    const fetch = forbidNetwork();
    const target = path.join(await temporaryRoot(), "existing");
    await mkdir(target);
    const original = '{"model":"echo","userContent":"preserve"}\n';
    await writeFile(path.join(target, "omega.agent.json"), original);
    await expect(initCommand([target, "--force", "--model", "custom:model", "--sandbox", "none"], io))
      .rejects.toThrow(/Nothing was written\.$/);
    expect(await readdir(target)).toEqual(["omega.agent.json"]);
    expect(await readFile(path.join(target, "omega.agent.json"), "utf8")).toBe(original);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([false, true])("refuses 302ai before any write, including with a supplied process key (existing target: %s)", async (existing) => {
    const fetch = forbidNetwork();
    vi.stubEnv("302AI_API_KEY", "process-env-placeholder-not-a-secret");
    const root = await temporaryRoot();
    const target = path.join(root, "unsupported-shell-key");
    const original = '{"model":"echo","userContent":"preserve"}\n';
    if (existing) {
      await mkdir(target);
      await writeFile(path.join(target, "omega.agent.json"), original);
    }
    const error = await initCommand([target, "--force", "--model", "302ai:gpt-4o-mini", "--sandbox", "none"], io).then(
      () => undefined, (reason: unknown) => reason
    );
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("302AI_API_KEY");
    expect(message).toContain("shell identifier");
    expect(message).toContain("echo");
    expect(message).toContain("native vendor:model");
    expect(message).toContain("custom gateway");
    expect(message).toMatch(/Nothing was written\.$/);
    expect(message).not.toContain("process-env-placeholder-not-a-secret");
    // No generated env file, first-run record/status input, or invalid export setup command exists.
    expect(await readdir(root)).toEqual(existing ? ["unsupported-shell-key"] : []);
    if (existing) {
      expect(await readdir(target)).toEqual(["omega.agent.json"]);
      expect(await readFile(path.join(target, "omega.agent.json"), "utf8")).toBe(original);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps the default echo registration and environment prefix unchanged", async () => {
    const fetch = forbidNetwork();
    const target = path.join(await temporaryRoot(), "echo-agent");
    expect(await initCommand([target, "--sandbox", "none"], io)).toBe(0);
    const source = await readFile(path.join(target, "quickstart.ts"), "utf8");
    const env = await readFile(path.join(target, ".env.example"), "utf8");
    expect(source).toContain("new ProviderRegistry().register(new EchoModelProvider())");
    expect(source).not.toContain("createProviderFromModel");
    expect(env.startsWith([
      "# Optional when using a non-echo model.",
      "OMEGA_MODEL_API_KEY=",
      "OMEGA_MODEL_BASE_URL=https://models.example/v1",
      "OMEGA_MODEL=",
      ""
    ].join("\n"))).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });
});

async function credentialRecord(target: string) {
  const text = await readFile(path.join(target, ".omega/first-run.json"), "utf8");
  const proof = JSON.parse(text) as AgentBuilderFirstRunProof;
  const item = proof.items.find((entry) => entry.kind === "credential")!;
  let output = "";
  await firstRunCommand(["status", "--dir", target, "--json"], {
    ...io, stdout: { write: (chunk: string) => void (output += chunk) }
  });
  const status = JSON.parse(output) as FirstRunStatusResult;
  return { proof, item, verdict: status.items.find((entry) => entry.id === item.id)!, text, output };
}

describe("status keeps model and sandbox credential requirements separate", () => {
  it.each([
    ["retained", "GOOGLE_API_KEY", "GEMINI_API_KEY"],
    ["retained", "GEMINI_API_KEY", "GOOGLE_API_KEY"],
    ["native", "GOOGLE_API_KEY", "GEMINI_API_KEY"],
    ["native", "GEMINI_API_KEY", "GOOGLE_API_KEY"]
  ])("requires exact %s sandbox ref %s, not model alias %s", async (kind, sandboxSecret, modelKey) => {
    const fetch = forbidNetwork();
    vi.stubEnv("OMEGA_MODEL_API_KEY", "gateway-placeholder-not-a-secret");
    vi.stubEnv(sandboxSecret, "");
    vi.stubEnv(modelKey, "model-placeholder-not-a-secret");
    const target = path.join(await temporaryRoot(), "overlapping-secret");
    const model = "google:gemini-3.5-flash";
    expect(await initCommand([target, "--model", model, "--sandbox", "none"], io)).toBe(0);
    const { proof, item } = await credentialRecord(target);
    const agentFile = path.join(target, "omega.agent.json");
    const agent = JSON.parse(await readFile(agentFile, "utf8"));
    // A no-egress fixture: status reads the policy but starts no sandbox or model.
    agent.sandbox = { mode: "local", root: ".omega/workspace", network: "full", inheritEnv: false, secretEnv: [sandboxSecret] };
    await writeFile(agentFile, JSON.stringify(agent));
    const recorded = kind === "retained"
      ? { ...item, evidence: `OMEGA_MODEL_API_KEY, ${sandboxSecret}`, command: `export OMEGA_MODEL_API_KEY=... ${sandboxSecret}=...` }
      : nativeCredentialForInit(item, model, [sandboxSecret]);
    await writeFile(path.join(target, ".omega/first-run.json"), JSON.stringify({
      ...proof, items: proof.items.map((entry) => entry.id === item.id ? recorded : entry)
    }));
    const blocked = await credentialRecord(target);
    expect(blocked.verdict).toMatchObject({ state: "blocked", missing: [`${sandboxSecret} environment value or availability proof`] });
    await firstRunCommand(["evidence", "--dir", target, "--secret", modelKey, "--json"], io);
    expect((await credentialRecord(target)).verdict.state).toBe("blocked");
    await firstRunCommand(["evidence", "--dir", target, "--secret", sandboxSecret, "--json"], io);
    const exact = await credentialRecord(target);
    expect(exact.verdict).toMatchObject({ state: "complete", missing: [] });
    expect(exact.output).not.toContain("placeholder-not-a-secret");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("native scaffold credential records", () => {
  it.each([
    [true, "ready", "complete"],
    [false, "needs_review", "blocked"]
  ] as const)("uses only the OpenAI credential (vendor key present: %s)", async (vendorKey, posture, state) => {
    const fetch = forbidNetwork();
    vi.stubEnv("OPENAI_API_KEY", vendorKey ? "vendor-placeholder-not-a-secret" : "");
    vi.stubEnv("OMEGA_MODEL_API_KEY", vendorKey ? "" : "obsolete-placeholder-not-a-secret");
    const target = path.join(await temporaryRoot(), "credential-agent");
    expect(await initCommand([target, "--model", "openai:gpt-4o-mini", "--sandbox", "none"], io)).toBe(0);
    const { proof, item, verdict, text, output } = await credentialRecord(target);
    expect(item).toMatchObject({ status: posture, evidence: "OPENAI_API_KEY", command: "export OPENAI_API_KEY=..." });
    expect(verdict).toMatchObject({ postureStatus: posture, state, checkStatus: vendorKey ? "ready" : "blocked" });
    expect(verdict.checks).toEqual(vendorKey ? ["OPENAI_API_KEY is set"] : []);
    expect(verdict.missing).toEqual(vendorKey ? [] : ["OPENAI_API_KEY environment value or availability proof"]);
    expect(proof.lifecycle?.find((stage) => stage.id === "connect")?.command).toBe("export OPENAI_API_KEY=...");
    for (const content of [text, output, await readFile(path.join(target, "README.md"), "utf8"), await readFile(path.join(target, "AGENTS.md"), "utf8")]) {
      expect(content).not.toContain("OMEGA_MODEL_API_KEY");
      expect(content).not.toContain("placeholder-not-a-secret");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["google:gemini-3.5-flash", "GEMINI_API_KEY", ["GEMINI_API_KEY", "GOOGLE_API_KEY"], "GOOGLE_API_KEY"],
    ["vertex:gemini-3.5-flash", "OMEGA_VERTEX_CREDS", ["OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "GOOGLE_APPLICATION_CREDENTIALS"], "GOOGLE_APPLICATION_CREDENTIALS"]
  ] as const)("records the primary and accepts a native credential alias for %s", async (model, primary, aliases, alias) => {
    const fetch = forbidNetwork();
    for (const key of aliases) vi.stubEnv(key, "");
    vi.stubEnv(alias, "alias-placeholder-not-a-secret");
    vi.stubEnv("OMEGA_MODEL_API_KEY", "");
    const target = path.join(await temporaryRoot(), "alias-agent");
    expect(await initCommand([target, "--model", model, "--sandbox", "none"], io)).toBe(0);
    const { item, verdict, text } = await credentialRecord(target);
    expect(item).toMatchObject({ status: "ready", evidence: primary, command: `export ${primary}=...` });
    expect(verdict).toMatchObject({ state: "complete", checks: [`${alias} is set`], missing: [] });
    expect(text).not.toContain("alias-placeholder-not-a-secret");
    vi.stubEnv(alias, "");
    const missing = await credentialRecord(target);
    expect(missing.verdict.state).toBe("blocked");
    expect(missing.verdict.missing).toEqual([`${aliases.join(" or ")} environment value or availability proof`]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("checks every native requirement, including Azure's endpoint", async () => {
    const fetch = forbidNetwork();
    vi.stubEnv("AZURE_OPENAI_API_KEY", "azure-placeholder-not-a-secret");
    vi.stubEnv("AZURE_OPENAI_ENDPOINT", "");
    vi.stubEnv("OMEGA_MODEL_API_KEY", "obsolete-placeholder-not-a-secret");
    const target = path.join(await temporaryRoot(), "azure-agent");
    expect(await initCommand([target, "--model", "azure:deployment", "--sandbox", "none"], io)).toBe(0);
    const { item, verdict } = await credentialRecord(target);
    expect(item).toMatchObject({ status: "needs_review", evidence: "AZURE_OPENAI_API_KEY, AZURE_OPENAI_ENDPOINT", command: "export AZURE_OPENAI_API_KEY=... AZURE_OPENAI_ENDPOINT=..." });
    expect(verdict.missing).toEqual(["AZURE_OPENAI_ENDPOINT environment value or availability proof"]);
    vi.stubEnv("AZURE_OPENAI_ENDPOINT", "https://example.openai.azure.com");
    expect((await credentialRecord(target)).verdict.state).toBe("complete");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not require a gateway credential for a keyless Ollama route", async () => {
    const fetch = forbidNetwork();
    vi.stubEnv("OMEGA_MODEL_API_KEY", "");
    vi.stubEnv("OLLAMA_API_KEY", "");
    const target = path.join(await temporaryRoot(), "ollama-agent");
    expect(await initCommand([target, "--model", "ollama:llama3.2", "--sandbox", "none"], io)).toBe(0);
    const { proof, item, verdict, text } = await credentialRecord(target);
    expect(item).toMatchObject({ status: "ready", evidence: "none: no required credential refs" });
    expect(item.command).toBeUndefined();
    expect(proof.lifecycle?.find((stage) => stage.id === "connect")?.command).toBeUndefined();
    expect(proof.lifecycle?.find((stage) => stage.id === "connect")?.evidence).toMatch(/0 secret refs$/);
    expect(verdict).toMatchObject({ state: "complete", missing: [] });
    expect(text).not.toContain("OMEGA_MODEL_API_KEY");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not pretend to verify Bedrock's AWS chain or require a gateway key", async () => {
    const fetch = forbidNetwork();
    vi.stubEnv("OMEGA_MODEL_API_KEY", "obsolete-placeholder-not-a-secret");
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "");
    vi.stubEnv("AWS_PROFILE", "placeholder-profile-not-read");
    const target = path.join(await temporaryRoot(), "bedrock-agent");
    expect(await initCommand([target, "--model", "bedrock:amazon.nova-micro-v1:0", "--sandbox", "none"], io)).toBe(0);
    const { proof, item, verdict, text } = await credentialRecord(target);
    expect(item).toMatchObject({ status: "needs_review", evidence: "none: no required credential refs" });
    expect(item.command).toBeUndefined();
    expect(proof.lifecycle?.find((stage) => stage.id === "connect")?.command).toBeUndefined();
    expect(proof.lifecycle?.find((stage) => stage.id === "connect")?.evidence).toMatch(/0 secret refs$/);
    expect(item.next).toContain("AWS credential chain");
    expect(verdict.state).toBe("blocked");
    expect(verdict.missing.join(" ")).toContain("AWS credential-chain verification (not performed by first-run status)");
    expect(text).not.toContain("OMEGA_MODEL_API_KEY");
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "bedrock-placeholder-not-a-secret");
    const token = await credentialRecord(target);
    expect(token.verdict).toMatchObject({ state: "complete", checks: ["AWS_BEARER_TOKEN_BEDROCK is set"], missing: [] });
    expect(token.output).not.toContain("bedrock-placeholder-not-a-secret");
    expect(fetch).not.toHaveBeenCalled();
  });
});
