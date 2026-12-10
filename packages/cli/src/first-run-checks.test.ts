import type { AgentBuilderFirstRunPostureItem } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkFirstRunCredential, firstRunChecksPhrase, firstRunChecksSummary, nativeCredentialForInit } from "./first-run-checks.js";

// Lead ruling 505 (2): the one count and wording omega init's `First-run checks:` line and omega first-run status's first
// line share. first-run-status-count.test.ts checks both commands against each other; this pins the wording itself.
describe("the shared count (first-run-checks.ts)", () => {
  it("names each item by its label in lower case, in checklist order, and leaves out an empty list", () => {
    const items = [
      { status: "blocked" as const, label: "Sandbox Posture" },
      { status: "ready" as const, label: "Trace Path" },
      { status: "needs_review" as const, label: "Release Packet" },
      { status: "needs_review" as const, label: "Model Credential" }
    ];
    expect(firstRunChecksSummary(items)).toEqual({
      readyItems: 1,
      reviewItems: 2,
      blockedItems: 1,
      totalItems: 4,
      summary: "1 of 4 ready; to review: release packet, model credential; blocked: sandbox posture"
    });
    expect(firstRunChecksSummary(items.filter((item) => item.status !== "blocked")).summary).toBe("1 of 3 ready; to review: release packet, model credential");
    expect(firstRunChecksSummary(items.filter((item) => item.status !== "needs_review")).summary).toBe("1 of 2 ready; blocked: sandbox posture");
    expect(firstRunChecksSummary([]).summary).toBe("0 of 0 ready");
  });
});

describe("the plain phrase for init's Checks line (first-run-checks.ts)", () => {
  const items = [
    { status: "ready" as const, label: "Model Credential" },
    { status: "blocked" as const, label: "Sandbox Posture" },
    { status: "ready" as const, label: "Trace Path" },
    { status: "needs_review" as const, label: "Release Packet" }
  ];

  it("counts the launch checks, names the ready ones, then the ones not yet ready, by their own labels in lower case", () => {
    expect(firstRunChecksPhrase(items, { namesReady: true })).toBe("2 of 4 launch checks ready: model credential, trace path; not yet: sandbox posture, release packet");
  });

  it("can leave the ready names out and keep the count and what is not ready", () => {
    expect(firstRunChecksPhrase(items, { namesReady: false })).toBe("2 of 4 launch checks ready; not yet: sandbox posture, release packet");
  });

  it("leaves out an empty list: nothing ready, or everything ready", () => {
    expect(firstRunChecksPhrase(items.filter((item) => item.status !== "ready"), { namesReady: true })).toBe("0 of 2 launch checks ready; not yet: sandbox posture, release packet");
    expect(firstRunChecksPhrase(items.filter((item) => item.status === "ready"), { namesReady: true })).toBe("2 of 2 launch checks ready: model credential, trace path");
  });
});

const credential = (evidence: string): AgentBuilderFirstRunPostureItem => ({
  id: "model-credential", kind: "credential", label: "Model Credential", status: "needs_review",
  detail: "Availability only", next: "Set the required environment variables.", evidence
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

function forbidNetwork() {
  const fetch = vi.fn(() => { throw new Error("credential checks must not call a provider"); });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("model aliases never replace exact sandbox secrets", () => {
  it.each(["GOOGLE_API_KEY", "GEMINI_API_KEY"])("retains legacy gateway semantics for %s", (sandboxSecret) => {
    const fetch = forbidNetwork();
    const other = sandboxSecret === "GOOGLE_API_KEY" ? "GEMINI_API_KEY" : "GOOGLE_API_KEY";
    vi.stubEnv("OMEGA_MODEL_API_KEY", "gateway-placeholder-not-a-secret");
    vi.stubEnv(sandboxSecret, "");
    vi.stubEnv(other, "alias-placeholder-not-a-secret");
    const item = credential(`OMEGA_MODEL_API_KEY, ${sandboxSecret}`);
    const input = { model: "google:gemini-3.5-flash", sandboxSecrets: [sandboxSecret], availableSecrets: [other] };
    expect(checkFirstRunCredential(item, input)).toEqual({
      passed: false, checks: ["OMEGA_MODEL_API_KEY is set"], missing: [`${sandboxSecret} environment value or availability proof`]
    });
    expect(checkFirstRunCredential(item, { ...input, availableSecrets: [sandboxSecret] }).passed).toBe(true);
    vi.stubEnv(sandboxSecret, "exact-placeholder-not-a-secret");
    expect(checkFirstRunCredential(item, input).passed).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["GOOGLE_API_KEY", "GEMINI_API_KEY"])("checks native sandbox ref %s exactly even when it overlaps the model group", (sandboxSecret) => {
    const fetch = forbidNetwork();
    const other = sandboxSecret === "GOOGLE_API_KEY" ? "GEMINI_API_KEY" : "GOOGLE_API_KEY";
    for (const name of ["GEMINI_API_KEY", "GOOGLE_API_KEY"]) vi.stubEnv(name, "");
    const model = "google:gemini-3.5-flash";
    const item = nativeCredentialForInit(credential("OMEGA_MODEL_API_KEY"), model, [sandboxSecret]);
    const input = { model, sandboxSecrets: [sandboxSecret], availableSecrets: [other] };
    expect(checkFirstRunCredential(item, input)).toEqual({
      passed: false, checks: [`${other} availability recorded`], missing: [`${sandboxSecret} environment value or availability proof`]
    });
    vi.stubEnv(other, "alias-placeholder-not-a-secret");
    expect(checkFirstRunCredential(item, { ...input, availableSecrets: [] }).missing).toEqual([`${sandboxSecret} environment value or availability proof`]);
    expect(checkFirstRunCredential(item, { ...input, availableSecrets: [sandboxSecret] }).passed).toBe(true);
    vi.stubEnv(sandboxSecret, "exact-placeholder-not-a-secret");
    expect(checkFirstRunCredential(item, { ...input, availableSecrets: [] }).passed).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not apply native whitespace rules to retained gateway sandbox refs", () => {
    const fetch = forbidNetwork();
    vi.stubEnv("OMEGA_MODEL_API_KEY", "gateway-placeholder-not-a-secret");
    vi.stubEnv("OMEGA_VERTEX_CREDS", " ");
    expect(checkFirstRunCredential(credential("OMEGA_MODEL_API_KEY, OMEGA_VERTEX_CREDS"), { model: "vertex:gemini-3.5-flash" }).passed).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("native credential availability without egress", () => {
  it("accepts recorded alias availability but still requires independent tool secrets", () => {
    for (const name of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "TOOL_TOKEN"]) vi.stubEnv(name, "");
    const item = credential("GEMINI_API_KEY, TOOL_TOKEN");
    expect(checkFirstRunCredential(item, { model: "google:gemini-3.5-flash", availableSecrets: ["GOOGLE_API_KEY"] })).toEqual({
      passed: false, checks: ["GOOGLE_API_KEY availability recorded"], missing: ["TOOL_TOKEN environment value or availability proof"]
    });
    expect(checkFirstRunCredential(item, { model: "google:gemini-3.5-flash", availableSecrets: ["GOOGLE_API_KEY", "TOOL_TOKEN"] }).passed).toBe(true);
  });

  it("does not discard tool secrets on a keyless route", () => {
    vi.stubEnv("TOOL_TOKEN", "");
    expect(checkFirstRunCredential(credential("TOOL_TOKEN"), { model: "ollama:llama3.2" }).missing).toEqual(["TOOL_TOKEN environment value or availability proof"]);
    vi.stubEnv("TOOL_TOKEN", "tool-placeholder-not-a-secret");
    expect(checkFirstRunCredential(credential("TOOL_TOKEN"), { model: "ollama:llama3.2" }).passed).toBe(true);
  });

  it("keeps legacy gateway records and echo behavior", () => {
    vi.stubEnv("OMEGA_MODEL_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "vendor-placeholder-not-a-secret");
    const item = credential("OMEGA_MODEL_API_KEY");
    expect(checkFirstRunCredential(item, { model: "hosted-model" }).passed).toBe(false);
    expect(checkFirstRunCredential(item, { model: "openai:gpt-4o-mini" }).passed).toBe(false);
    vi.stubEnv("OMEGA_MODEL_API_KEY", "gateway-placeholder-not-a-secret");
    expect(checkFirstRunCredential(item, { model: "hosted-model" }).checks).toEqual(["OMEGA_MODEL_API_KEY is set"]);
    expect(checkFirstRunCredential(item, { model: "openai:gpt-4o-mini" }).checks).toEqual(["OMEGA_MODEL_API_KEY is set"]);
    expect(checkFirstRunCredential(credential(""), { model: "unknown:model" }).missing).toEqual(["no credential refs were recorded"]);
    expect(checkFirstRunCredential(item, { model: "echo" })).toEqual({
      passed: true, checks: ["echo model uses the local provider and does not require an external model secret"], missing: []
    });
  });
});


describe("native credential preparation", () => {
  it.each(["ollama:llama3.2", "bedrock:amazon.nova-micro-v1:0"])("records nonempty evidence without inventing an env ref for %s", (model) => {
    const item = { ...credential("OMEGA_MODEL_API_KEY"), command: "export OMEGA_MODEL_API_KEY=..." };
    const prepared = nativeCredentialForInit(item, model, []);
    expect(prepared.evidence).toBe("none: no required credential refs");
    expect(prepared.evidence).not.toMatch(/^[A-Z][A-Z0-9_]*$/);
    expect(prepared.command).toBeUndefined();
  });

  it("retains sandbox refs while replacing only the generic model requirement", () => {
    const item = { ...credential("OMEGA_MODEL_API_KEY, TOOL_TOKEN"), command: "export OMEGA_MODEL_API_KEY=..." };
    expect(nativeCredentialForInit(item, "openai:gpt-4o-mini", ["TOOL_TOKEN", "TOOL_TOKEN"])).toMatchObject({
      evidence: "OPENAI_API_KEY, TOOL_TOKEN", command: "export OPENAI_API_KEY=... TOOL_TOKEN=..."
    });
    expect(nativeCredentialForInit(item, "ollama:llama3.2", ["TOOL_TOKEN"])).toMatchObject({
      evidence: "TOOL_TOKEN", command: "export TOOL_TOKEN=..."
    });
    expect(nativeCredentialForInit(item, "bedrock:amazon.nova-micro-v1:0", ["TOOL_TOKEN"])).toMatchObject({
      evidence: "TOOL_TOKEN", command: "export TOOL_TOKEN=..."
    });
    expect(nativeCredentialForInit(item, "echo", ["TOOL_TOKEN"])).toBe(item);
  });
});
