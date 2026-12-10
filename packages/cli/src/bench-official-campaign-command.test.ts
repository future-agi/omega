import { describe, expect, it, vi } from "vitest";
import type {
  TerminalBenchOfficialCampaignHarborExecutorOptions,
  TerminalBenchOfficialCampaignTrialExecutor
} from "@omega/bench";
import {
  benchOfficialCampaignCommand,
  officialCampaignAlphaParityCompositionReference,
} from "./bench-official-campaign-command.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import type { ConnectConfig, ConnectCredential } from "./connect/store.js";
import { bench } from "./index.js";

const ACCESS_TOKEN = "oauth-access-token-must-not-leak";
const REFRESH_TOKEN = "oauth-refresh-token-must-not-leak";
const ACCOUNT_ID = "chatgpt-account-id-must-not-leak";

describe("bench official-campaign CLI wrapper", () => {
  it("routes omega bench official-campaign to concise wrapper help", async () => {
    let output = "";
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      output += chunk.toString();
      return true;
    });
    try {
      await expect(bench(["official-campaign", "--help"])).resolves.toBe(0);
    } finally {
      write.mockRestore();
    }

    expect(output).toContain("omega bench official-campaign run");
    expect(output).toContain("no-spend by default");
    expect(output).toContain("--omega-codex-oauth");
  });

  it("does not load OAuth or create a Harbor executor for dry-run", async () => {
    let storeLoads = 0;
    let delegatedArgs: readonly string[] | undefined;
    const exitCode = await benchOfficialCampaignCommand([
      "run",
      "--plan", "plan.json",
      "--parity-proof", "parity.json",
      "--omega-codex-oauth",
      "--json"
    ], {
      store: {
        load: async () => {
          storeLoads += 1;
          throw new Error("dry-run must not read credentials");
        }
      },
      runCampaignCommand: async (args, dependencies = {}) => {
        delegatedArgs = args;
        expect(dependencies.createHarborExecutor).toBeUndefined();
        expect(dependencies.runtimeAgentParityFingerprint).toBeUndefined();
        return 0;
      }
    });

    expect(exitCode).toBe(0);
    expect(storeLoads).toBe(0);
    expect(delegatedArgs).toEqual([
      "run",
      "--plan", "plan.json",
      "--parity-proof", "parity.json",
      "--json"
    ]);
  });

  it("injects the installed alpha-parity fingerprint into non-OAuth execution", async () => {
    let delegatedFingerprint: string | undefined;
    const exitCode = await benchOfficialCampaignCommand([
      "run", "--execute"
    ], {
      runCampaignCommand: async (_args, dependencies = {}) => {
        delegatedFingerprint = dependencies.runtimeAgentParityFingerprint;
        return 0;
      }
    });

    expect(exitCode).toBe(0);
    expect(delegatedFingerprint).toBe(officialCampaignAlphaParityCompositionReference().compositionFingerprint);
  });

  it("injects account-bound OAuth only into the Harbor executor environment and redacts output", async () => {
    const parentEnvironment: NodeJS.ProcessEnv = {
      PATH: "/fixture/bin",
      OMEGA_TB_AUTH_MODE: "apiKey",
      OMEGA_TB_OAUTH_TOKEN: "stale-parent-token",
      OMEGA_TB_OAUTH_ACCOUNT_ID: "stale-parent-account",
      OMEGA_TB_OAUTH_REFRESH: "stale-parent-refresh"
    };
    const originalParentEnvironment = { ...parentEnvironment };
    const stdout: string[] = [];
    const stderr: string[] = [];
    let delegatedArgs: readonly string[] | undefined;
    let harborOptions: TerminalBenchOfficialCampaignHarborExecutorOptions | undefined;
    const fakeExecutor: TerminalBenchOfficialCampaignTrialExecutor = async () => {
      throw new Error("fixture executor must not run");
    };

    const exitCode = await benchOfficialCampaignCommand([
      "run",
      "--plan", "plan.json",
      "--parity-proof", "parity.json",
      "--execute",
      "--state", "state.json",
      "--receipt-out", "receipt.json",
      "--omega-codex-oauth",
      "--json"
    ], {
      env: parentEnvironment,
      store: { load: async () => oauthConfig() },
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      createHarborExecutor: (options) => {
        harborOptions = options;
        return fakeExecutor;
      },
      runCampaignCommand: async (args, dependencies = {}) => {
        delegatedArgs = args;
        expect(dependencies.runtimeAgentParityFingerprint).toBe(
          officialCampaignAlphaParityCompositionReference().compositionFingerprint,
        );
        expect(dependencies.createHarborExecutor?.({
          inheritOutput: false,
          resumeDeadOwner: true
        })).toBe(fakeExecutor);
        dependencies.stdout?.(`access=${ACCESS_TOKEN};account=${ACCOUNT_ID}\n`);
        dependencies.stderr?.(`refresh=${REFRESH_TOKEN}\n`);
        return 0;
      }
    });

    expect(exitCode).toBe(0);
    expect(delegatedArgs).not.toContain("--omega-codex-oauth");
    expect(parentEnvironment).toEqual(originalParentEnvironment);
    expect(harborOptions).toMatchObject({
      inheritOutput: false,
      resumeDeadOwner: true,
      runtimeAgentParityFingerprint: officialCampaignAlphaParityCompositionReference().compositionFingerprint,
      environment: {
        PATH: "/fixture/bin",
        OMEGA_TB_AUTH_MODE: "oauth",
        OMEGA_TB_OAUTH_TOKEN: ACCESS_TOKEN,
        OMEGA_TB_OAUTH_ACCOUNT_ID: ACCOUNT_ID,
        OMEGA_TB_OAUTH_REFRESH: REFRESH_TOKEN
      }
    });
    const commandFacingOutput = [...stdout, ...stderr, JSON.stringify(delegatedArgs)].join("\n");
    expect(commandFacingOutput).not.toContain(ACCESS_TOKEN);
    expect(commandFacingOutput).not.toContain(REFRESH_TOKEN);
    expect(commandFacingOutput).not.toContain(ACCOUNT_ID);
  });

  it("omits a stale inherited refresh token when the bound credential has no refresh token", async () => {
    let harborOptions: TerminalBenchOfficialCampaignHarborExecutorOptions | undefined;
    const fakeExecutor: TerminalBenchOfficialCampaignTrialExecutor = async () => {
      throw new Error("fixture executor must not run");
    };

    const exitCode = await benchOfficialCampaignCommand([
      "run", "--execute", "--omega-codex-oauth"
    ], {
      env: { OMEGA_TB_OAUTH_REFRESH: "stale-refresh" },
      store: { load: async () => oauthConfig({ includeRefresh: false }) },
      createHarborExecutor: (options) => {
        harborOptions = options;
        return fakeExecutor;
      },
      runCampaignCommand: async (_args, dependencies = {}) => {
        dependencies.createHarborExecutor?.({ inheritOutput: true, resumeDeadOwner: false });
        return 0;
      }
    });

    expect(exitCode).toBe(0);
    expect(harborOptions?.environment).not.toHaveProperty("OMEGA_TB_OAUTH_REFRESH");
  });

  it("rejects duplicate OAuth flags before credential access or delegation", async () => {
    let storeLoads = 0;
    let delegated = false;
    const stderr: string[] = [];
    const exitCode = await benchOfficialCampaignCommand([
      "run",
      "--execute",
      "--omega-codex-oauth",
      "--omega-codex-oauth"
    ], {
      store: {
        load: async () => {
          storeLoads += 1;
          return oauthConfig();
        }
      },
      stderr: (text) => stderr.push(text),
      runCampaignCommand: async () => {
        delegated = true;
        return 0;
      }
    });

    expect(exitCode).toBe(1);
    expect(storeLoads).toBe(0);
    expect(delegated).toBe(false);
    expect(stderr.join("")).toContain("Duplicate flag: --omega-codex-oauth");
  });

  it("fails closed before delegation when ToS or account binding is missing", async () => {
    const cases = [
      {
        config: oauthConfig({ tosAcknowledged: false }),
        expected: "acknowledgement"
      },
      {
        config: oauthConfig({ accountId: undefined }),
        expected: "account-bound"
      }
    ] as const;

    for (const fixture of cases) {
      const stderr: string[] = [];
      let delegated = false;
      const exitCode = await benchOfficialCampaignCommand([
        "run", "--execute", "--omega-codex-oauth"
      ], {
        store: { load: async () => fixture.config },
        stderr: (text) => stderr.push(text),
        runCampaignCommand: async () => {
          delegated = true;
          return 0;
        }
      });

      expect(exitCode).toBe(1);
      expect(delegated).toBe(false);
      expect(stderr.join("")).toContain(fixture.expected);
      expect(stderr.join("")).not.toContain(ACCESS_TOKEN);
    }
  });
});

function oauthConfig(options: {
  readonly tosAcknowledged?: boolean;
  readonly accountId?: string | undefined;
  readonly includeRefresh?: boolean;
} = {}): ConnectConfig {
  const accountId = Object.prototype.hasOwnProperty.call(options, "accountId")
    ? options.accountId
    : ACCOUNT_ID;
  const credential: ConnectCredential = {
    vendor: "openai",
    authMode: "oauth",
    secret: new RedactedSecret(ACCESS_TOKEN, "openai-oauth"),
    ...(options.includeRefresh === false
      ? {}
      : { refreshToken: new RedactedSecret(REFRESH_TOKEN, "openai-refresh") }),
    ...(accountId !== undefined ? { meta: { chatgptAccountId: accountId } } : {})
  };
  return {
    version: 1,
    tosAcknowledged: options.tosAcknowledged ?? true,
    credentials: { openai: credential }
  };
}
