/**
 * The company's sign-in rules for a run that names no model: `omega society run` takes the provider a plain `omega chat`
 * takes, so the rules that chat applies at its launch hold for it too. Each refusal stands next to a rule that allows
 * the same saved choice. The real resolver runs in a fresh home with fake credentials; nothing is sent.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setManagedSettingsSystemPathForTests } from "./chat/managed-settings.js";
import { rememberEnvKey } from "./chat/unnamed-model.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore, type ConnectAuthMode, type ConnectVendor } from "./connect/store.js";
import { saveGatewayAuth } from "./gateway-auth-store.js";
import { societyCommand } from "./society-command.js";
import { resolveSocietyModel } from "./society-run-command.js";

const FAKE_KEY = ["sk", "company", "rules", "test"].join("-");

let base: string;
let env: NodeJS.ProcessEnv;
let omegaHome: string;
let workspace: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "omega-company-rules-"));
  omegaHome = path.join(base, ".omega");
  workspace = path.join(base, "work");
  await mkdir(omegaHome, { recursive: true });
  await mkdir(path.join(workspace, ".omega"), { recursive: true });
  env = { HOME: base, OMEGA_HOME: omegaHome, OMEGA_BRAIN_DIR: path.join(base, "brain") };
});
afterEach(async () => {
  setManagedSettingsSystemPathForTests(undefined);
  await rm(base, { recursive: true, force: true });
});

async function save(vendor: ConnectVendor, authMode: ConnectAuthMode): Promise<void> {
  await new OmegaConnectStore({ dir: omegaHome }).setCredential({
    vendor,
    authMode,
    secret: new RedactedSecret(FAKE_KEY, "test"),
    source: "manual",
    ...(authMode === "oauth" ? { meta: { chatgptAccountId: "account-of-the-test" } } : {}),
  });
}

async function project(config: Record<string, unknown>): Promise<void> {
  await writeFile(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify(config));
}

/** What the run says under `auth`, or `undefined` when it has a model to run on. */
async function refusal(auth?: Record<string, unknown>): Promise<string | undefined> {
  const rules = path.join(base, "rules.json");
  await writeFile(rules, JSON.stringify(auth === undefined ? {} : { auth }));
  setManagedSettingsSystemPathForTests(rules);
  const resolved = await resolveSocietyModel(undefined, env, workspace);
  return resolved.ok ? undefined : resolved.message;
}

const PROVIDER =
  'Blocked by managed settings: Provider "openai" is not permitted by managed policy (allowed: anthropic).';
const method = (used: string, allowed: string): string =>
  `Blocked by managed settings: Login method "${used}" is not allowed by managed policy (allowed: ${allowed}).`;
const forced = (used: string, wanted: string): string =>
  `Blocked by managed settings: Managed policy requires login method "${wanted}" (attempted "${used}").`;

const KEY_CHOICES: readonly (readonly [string, () => Promise<void>])[] = [
  ["a key saved with omega login", () => save("openai", "apiKey")],
  [
    "a backend saved in the project, with its key in the environment",
    async () => {
      env["OPENAI_API_KEY"] = FAKE_KEY;
      await project({ backend: "openai" });
    },
  ],
  [
    "a backend saved in the project, with a saved key",
    async () => {
      await save("openai", "apiKey");
      await project({ backend: "openai", model: "gpt-4o" });
    },
  ],
  [
    "a model with its provider saved in the project",
    async () => {
      env["OPENAI_API_KEY"] = FAKE_KEY;
      await project({ model: "openai/gpt-4o" });
    },
  ],
  [
    "a yes to the key in the environment",
    async () => {
      env["OPENAI_API_KEY"] = FAKE_KEY;
      expect(rememberEnvKey(env, "OPENAI_API_KEY")).toBe(true);
    },
  ],
];

describe("the company's sign-in rules in a society run without --model", () => {
  it.each(KEY_CHOICES)("%s", async (_name, choose) => {
    await choose();
    expect(await refusal()).toBeUndefined();
    expect(await refusal({ allowedProviders: ["anthropic"] })).toBe(PROVIDER);
    expect(await refusal({ allowedProviders: ["openai"] })).toBeUndefined();
    expect(await refusal({ allowedLoginMethods: ["oauth-browser"] })).toBe(
      method("api-key", "oauth-browser"),
    );
    expect(await refusal({ allowedLoginMethods: ["api-key"] })).toBeUndefined();
    expect(await refusal({ forceLoginMethod: "oauth-browser" })).toBe(
      forced("api-key", "oauth-browser"),
    );
    expect(await refusal({ forceLoginMethod: "api-key" })).toBeUndefined();
  });

  it.each([
    ["alone", async () => {}],
    ["with the backend saved in the project", () => project({ backend: "openai" })],
    [
      "next to a key in the environment, which it wins over",
      async () => {
        env["OPENAI_API_KEY"] = FAKE_KEY;
      },
    ],
  ])("a saved sign-in, %s", async (_name, more) => {
    await save("openai", "oauth");
    await more();
    expect(await refusal()).toBeUndefined();
    expect(await refusal({ allowedProviders: ["anthropic"] })).toBe(PROVIDER);
    expect(await refusal({ allowedProviders: ["openai"] })).toBeUndefined();
    expect(await refusal({ allowedLoginMethods: ["api-key"] })).toBe(
      method("oauth-browser", "api-key"),
    );
    // The saved sign-in does not say which of the two it was.
    expect(await refusal({ allowedLoginMethods: ["oauth-browser"] })).toBeUndefined();
    expect(await refusal({ allowedLoginMethods: ["oauth-device"] })).toBeUndefined();
    expect(await refusal({ forceLoginMethod: "api-key" })).toBe(forced("oauth-browser", "api-key"));
    expect(await refusal({ forceLoginMethod: "oauth-browser" })).toBeUndefined();
  });

  it("a saved gateway login, whatever keys are in the environment", async () => {
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.example.test",
        authMode: "device",
        accessToken: FAKE_KEY,
        user: { id: "user", email: "user@example.test", name: "User" },
        org: { id: "org", name: "Org", plan: "free" },
      },
      env,
    );
    env["OPENAI_API_KEY"] = FAKE_KEY;
    expect(await refusal({ allowedLoginMethods: ["gateway"] })).toBeUndefined();
    expect(await refusal({ forceLoginMethod: "gateway" })).toBeUndefined();
    expect(await refusal({ allowedLoginMethods: ["oauth-browser"] })).toBe(
      method("gateway", "oauth-browser"),
    );
    // A gateway is no vendor of the list; omega chat asks it for its login method only.
    expect(await refusal({ allowedProviders: ["anthropic"] })).toBeUndefined();
  });

  it("the organization, as omega chat takes it from OMEGA_ORG_ID", async () => {
    await save("openai", "apiKey");
    expect(await refusal({ forceOrgId: "org-a" })).toContain(
      'Blocked by managed settings: Managed policy requires organization "org-a"',
    );
    env["OMEGA_ORG_ID"] = "org-a";
    expect(await refusal({ forceOrgId: "org-a" })).toBeUndefined();
  });

  it("the offline echo stays offline under any rule", async () => {
    await project({ backend: "echo" });
    expect(await refusal({ allowedProviders: ["anthropic"] })).toBeUndefined();
    expect(await refusal({ forceLoginMethod: "api-key" })).toBeUndefined();
  });

  it("ends the run with exit 2", async () => {
    await save("openai", "apiKey");
    expect(await refusal({ allowedProviders: ["anthropic"] })).toBe(PROVIDER);
    let err = "";
    const code = await societyCommand(["run", "--goal", "Compare two rate limiters"], {
      stdout: { write: () => true },
      stderr: {
        write: (chunk: string) => {
          err += chunk;
          return true;
        },
      },
      env,
      workspaceRoot: workspace,
    });
    expect(code).toBe(2);
    expect(err).toContain(PROVIDER);
  });
});
