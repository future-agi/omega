import { describe, expect, it, vi } from "vitest";

const { fetchMock, pooledMock } = vi.hoisted(() => ({ fetchMock: vi.fn(), pooledMock: vi.fn() }));
vi.mock("./chat/account-usage-limits.js", () => ({
  fetchAccountUsageLimits: fetchMock,
  formatAccountUsageLimitsText: (report: { account?: { provider?: string } }) =>
    `Usage provider: ${report.account?.provider ?? "unknown"}`,
}));

import { usageLimitsCommand } from "./usage-limits-command.js";

describe("usageLimitsCommand", () => {
  it("includes secret-free pooled account status in JSON and text", async () => {
    pooledMock.mockResolvedValueOnce([
      {
        index: 0,
        id: "acct-1",
        label: "Work",
        providerId: "anthropic",
        authMethod: "api-key",
        active: true,
        status: "cooldown",
        strategy: "round_robin",
        cooldownUntil: Date.now() + 5000,
        requestCount: 2,
      },
    ]);
    fetchMock.mockResolvedValueOnce({
      session: {},
      account: { provider: "proxy" },
      rateLimits: { buckets: [] },
      fetchedAt: "2026-12-29T00:00:00.000Z",
    });
    let json = "";
    await usageLimitsCommand(["--json"], {
      env: {},
      getPooledAccounts: async () => [
        {
          index: 0,
          id: "acct-1",
          label: "Work",
          providerId: "anthropic",
          authMethod: "api-key",
          active: true,
          status: "cooldown",
          strategy: "round_robin",
          cooldownUntil: Date.now() + 5000,
          requestCount: 2,
        },
      ],
      stdout: {
        write: (value) => {
          json += value;
          return true;
        },
      },
    });
    const parsed = JSON.parse(json) as { accounts: Array<Record<string, unknown>> };
    expect(parsed.accounts).toHaveLength(1);
    expect(parsed.accounts[0]).toMatchObject({
      id: "acct-1",
      label: "Work",
      provider: "anthropic",
      health: "cooldown",
      strategy: "round_robin",
    });
    expect(json).not.toMatch(/(?:Bearer\s|sk-[A-Za-z0-9]|supersecret|made-up)/iu);
    pooledMock.mockResolvedValueOnce([
      {
        index: 1,
        id: "acct-2",
        label: "Team",
        providerId: "openai",
        authMethod: "oauth",
        active: false,
        status: "ok",
        strategy: "fill_first",
        requestCount: 0,
      },
    ]);
    fetchMock.mockResolvedValueOnce({
      session: {},
      account: { provider: "proxy" },
      rateLimits: { buckets: [] },
      fetchedAt: "2026-12-29T00:00:00.000Z",
    });
    let text = "";
    await usageLimitsCommand([], {
      env: {},
      getPooledAccounts: async () => [
        {
          index: 1,
          id: "acct-2",
          label: "Team",
          providerId: "openai",
          authMethod: "oauth",
          active: false,
          status: "ok",
          strategy: "fill_first",
          requestCount: 0,
        },
      ],
      stdout: {
        write: (value) => {
          text += value;
          return true;
        },
      },
    });
    expect(text).toContain("Accounts");
    expect(text).toContain("Team");
    expect(text).not.toMatch(/(?:Bearer\s|sk-[A-Za-z0-9]|supersecret|made-up)/iu);
  });
  it("prints stable JSON and forwards refresh", async () => {
    const report = {
      session: {},
      account: { provider: "proxy" },
      rateLimits: { buckets: [] },
      fetchedAt: "2026-12-29T00:00:00.000Z",
    };
    fetchMock.mockResolvedValueOnce(report);
    let out = "";
    const code = await usageLimitsCommand(["--json", "--refresh"], {
      env: {},
      stdout: {
        write: (value) => {
          out += value;
          return true;
        },
      },
    });
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ ...report, accounts: [] });
    expect(fetchMock).toHaveBeenCalledWith(expect.objectContaining({ refresh: true, env: {} }));
  });

  it("supports limits alias text and rejects unknown flags", async () => {
    fetchMock.mockResolvedValueOnce({ account: { provider: "anthropic" } });
    let out = "";
    expect(
      await usageLimitsCommand([], {
        stdout: {
          write: (value) => {
            out += value;
            return true;
          },
        },
      }),
    ).toBe(0);
    expect(out).toContain("anthropic");
    expect(out.endsWith("\n")).toBe(true);
    expect(out.endsWith(" ")).toBe(false);
    let err = "";
    expect(
      await usageLimitsCommand(["--bad"], {
        stderr: {
          write: (value) => {
            err += value;
            return true;
          },
        },
      }),
    ).toBe(2);
    expect(err).toContain("Unknown option");
  });
});
