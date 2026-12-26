import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setManagedSettingsSystemPathForTests } from "../chat/managed-settings.js";
import { ModelPolicyRefusedError } from "../model-policy.js";
import { OmegaProviderStore } from "./provider-store.js";
import { providersCommand } from "./providers-command.js";

// What may stop `omega provider check --live` before it sends anything: the managed model policy, and local-only mode.

let dir: string;
let realFetch: typeof fetch;
let requests: string[];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-provider-check-policy-"));
  requests = [];
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    requests.push(String(input instanceof Request ? input.url : input));
    return Response.json({ data: [] });
  }) as typeof fetch;
});

afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  globalThis.fetch = realFetch;
  rmSync(dir, { recursive: true, force: true });
});

async function check(args: readonly string[], env: NodeJS.ProcessEnv = {}) {
  const lines: string[] = [];
  const write = { write: (chunk: string) => lines.push(chunk) };
  const code = await providersCommand(["check", ...args], {
    stdout: write,
    stderr: write,
    env: { OMEGA_HOME: dir, OPENAI_API_KEY: "sk-fake-policy-0000", ...env },
    store: new OmegaProviderStore({ dir, env: {} }),
    cacheDir: dir,
  });
  return { code, text: lines.join("") };
}

function managed(denylist: readonly string[], auth?: object): void {
  const file = path.join(dir, "managed.json");
  writeFileSync(
    file,
    JSON.stringify({ protocol: "omega-managed-settings/v1", models: { denylist }, auth }),
    { mode: 0o600 },
  );
  setManagedSettingsSystemPathForTests(file);
}

describe("omega provider check --live under a managed model policy", () => {
  it("sends nothing for a model the policy refuses", async () => {
    managed(["openai/*"]);
    await expect(check(["openai/gpt-4o-mini", "--live"])).rejects.toThrow(ModelPolicyRefusedError);
    expect(requests).toEqual([]);
  });

  it("still names the key without --live, which sends nothing", async () => {
    managed(["openai/*"]);
    expect((await check(["openai/gpt-4o-mini"])).text).toContain(
      "key found  openai/api/gpt-4o-mini",
    );
    expect(requests).toEqual([]);
  });

  it("checks a model the policy allows", async () => {
    managed(["anthropic/*"]);
    expect((await check(["openai/gpt-4o-mini", "--live"])).code).toBe(0);
    expect(requests).toHaveLength(1);
  });
});

describe("omega provider check --live under a managed list of providers", () => {
  it("sends nothing to a provider that is not on it, and says so", async () => {
    managed([], { allowedProviders: ["anthropic"] });
    await expect(check(["openai/gpt-4o-mini", "--live"])).rejects.toThrow(
      new ModelPolicyRefusedError(
        'Provider "openai" is not permitted by managed policy (allowed: anthropic).',
      ),
    );
    expect(requests).toEqual([]);
    expect((await check(["openai/gpt-4o-mini"])).code).toBe(0);
  });

  it("checks one that is on it, whatever the policy says about signing in", async () => {
    managed([], { allowedProviders: ["open*"], forceLoginMethod: "gateway", forceOrgId: "org-a" });
    expect((await check(["openai/gpt-4o-mini", "--live"])).code).toBe(0);
    expect(requests).toHaveLength(1);
  });

  it("sends nothing when the managed settings cannot be read", async () => {
    managed([]);
    writeFileSync(path.join(dir, "managed.json"), "not json");
    await expect(check(["openai/gpt-4o-mini", "--live"])).rejects.toThrow(/failed closed/u);
    expect(requests).toEqual([]);
  });
});

describe("omega provider check --live in local-only mode", () => {
  it("sends nothing to another computer, and says why", async () => {
    const { code, text } = await check(["openai/gpt-4o-mini", "--live"], { OMEGA_LOCAL_ONLY: "1" });
    expect(code).toBe(1);
    expect(text).toContain(
      "A live provider check is off in local-only mode (OMEGA_LOCAL_ONLY=1) because it would send your text or files to another machine; unset OMEGA_LOCAL_ONLY to use it. Nothing was sent.",
    );
    expect(requests).toEqual([]);
  });

  it("checks a server on this computer", async () => {
    const env = { OMEGA_LOCAL_ONLY: "1", OPENAI_BASE_URL: "http://127.0.0.1:9/v1" };
    expect((await check(["openai/gpt-4o-mini", "--live"], env)).code).toBe(0);
    expect(requests).toEqual(["http://127.0.0.1:9/v1/models"]);
  });

  it("checks a server on the private network, and says which address it asks", async () => {
    const env = { OMEGA_LOCAL_ONLY: "1", OPENAI_BASE_URL: "http://192.168.7.20:9/v1" };
    const { code, text } = await check(["openai/gpt-4o-mini", "--live"], env);
    expect(code).toBe(0);
    expect(text).toContain(
      "Local-only mode is on (OMEGA_LOCAL_ONLY=1). Asking http://192.168.7.20:9.",
    );
    expect(requests).toEqual(["http://192.168.7.20:9/v1/models"]);
  });

  it("says nothing of it with the setting off", async () => {
    const { text } = await check(["openai/gpt-4o-mini", "--live"], {
      OPENAI_BASE_URL: "http://192.168.7.20:9/v1",
    });
    expect(text).not.toContain("ocal-only");
  });
});
