import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProviderFromModel } from "@omega/core";
import { resolveChatStartupRuntime } from "./startup-runtime.js";

const roots: string[] = [];
async function* emptyInput(): AsyncIterable<string> {}
function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-local-only-startup-"));
  mkdirSync(path.join(root, ".omega"));
  roots.push(root);
  return root;
}

describe("local-only chat startup", () => {
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("refuses a resolved remote provider before a session can send", async () => {
    const root = workspace();
    const provider = createProviderFromModel("openai:stub", {
      env: { OPENAI_BASE_URL: "https://vendor.example/v1", OPENAI_API_KEY: "fake" },
      retry: false,
    });
    const result = await resolveChatStartupRuntime([], {
      workspace: root,
      provider,
      env: { OMEGA_HOME: root, OMEGA_LOCAL_ONLY: "1" },
      stdin: emptyInput(),
      isTty: false,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("OMEGA_LOCAL_ONLY=1");
    expect(result.message).toContain("Choose Ollama/LM Studio or unset OMEGA_LOCAL_ONLY");
  });

  it("keeps the existing local-address rule working", async () => {
    const root = workspace();
    const provider = createProviderFromModel("openai:stub", {
      env: { OPENAI_BASE_URL: "http://127.0.0.1:11434/v1", OPENAI_API_KEY: "fake" },
      retry: false,
    });
    const result = await resolveChatStartupRuntime([], {
      workspace: root,
      provider,
      env: { OMEGA_HOME: root, OMEGA_LOCAL_ONLY: "1" },
      stdin: emptyInput(),
      isTty: false,
    });
    expect(result.ok).toBe(true);
  });
});
