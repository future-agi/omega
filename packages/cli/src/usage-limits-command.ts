import type { PooledAccountStatus } from "./providers/account-pool.js";
import {
  fetchAccountUsageLimits,
  formatAccountUsageLimitsText,
  type AccountUsageLimitsSnapshot,
} from "./chat/account-usage-limits.js";

export interface UsageLimitsCommandIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly stderr?: Pick<NodeJS.WriteStream, "write">;
  readonly env?: NodeJS.ProcessEnv;
  readonly getPooledAccounts?: (env: NodeJS.ProcessEnv) => Promise<readonly PooledAccountStatus[]>;
}

const write = (io: UsageLimitsCommandIo, text: string): void => {
  (io.stdout ?? process.stdout).write(text);
};

function formatPooledAccountsText(accounts: readonly Record<string, unknown>[]): string {
  if (accounts.length === 0) return "Accounts\n  none\n";
  const rows = accounts.map((row) => {
    const reset =
      typeof row.resetInMs === "number"
        ? ` reset in ${Math.ceil(Math.max(0, row.resetInMs) / 1000)}s`
        : "";
    return `  ${String(row.label)} (${String(row.id)}) ${String(row.provider)} ${String(row.authMethod)} ${String(row.health)}${row.active === true ? " active" : ""} ${String(row.strategy)}${reset}`;
  });
  return `Accounts\n${rows.join("\n")}\n`;
}

function parseArgs(args: readonly string[]): {
  readonly json: boolean;
  readonly refresh: boolean;
  readonly invalid?: string;
} {
  let json = false;
  let refresh = false;
  for (const arg of args) {
    if (arg === "--json") json = true;
    else if (arg === "--refresh") refresh = true;
    else if (arg === "--help" || arg === "-h") continue;
    else return { json, refresh, invalid: arg };
  }
  return { json, refresh };
}

/** Standalone `omega usage` / `omega limits`; all provider calls remain inside the on-demand fetcher. */
export async function usageLimitsCommand(
  args: readonly string[],
  io: UsageLimitsCommandIo = {},
): Promise<number> {
  const parsed = parseArgs(args);
  if (parsed.invalid !== undefined) {
    (io.stderr ?? process.stderr).write(
      `Unknown option for usage/limits: ${parsed.invalid}. Use --json or --refresh.\n`,
    );
    return 2;
  }
  if (args.includes("--help") || args.includes("-h")) {
    write(io, "Usage: omega usage|limits [--json] [--refresh]\n");
    return 0;
  }
  const env = io.env ?? process.env;
  const report = await fetchAccountUsageLimits({ refresh: parsed.refresh, env });
  const pooled =
    io.getPooledAccounts === undefined
      ? await (async () => {
          const [{ OmegaProviderStore }, { listPooledAccountStatuses }] = await Promise.all([
            import("./providers/provider-store.js"),
            import("./providers/account-pool.js"),
          ]);
          return await listPooledAccountStatuses(new OmegaProviderStore({ env }));
        })()
      : await io.getPooledAccounts(env);
  const now = Date.now();
  const accounts = pooled.map((row) => {
    const cooldownUntil = row.cooldownUntil;
    const quotaExhaustedUntil = row.quotaExhaustedUntil;
    const resetAt = Math.max(cooldownUntil ?? 0, quotaExhaustedUntil ?? 0) || undefined;
    return {
      id: row.id,
      label: row.label,
      provider: row.providerId,
      authMethod: row.authMethod,
      active: row.active,
      health: row.status,
      strategy: row.strategy,
      ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
      ...(quotaExhaustedUntil !== undefined ? { quotaExhaustedUntil } : {}),
      ...(resetAt !== undefined ? { resetAt, resetInMs: Math.max(0, resetAt - now) } : {}),
    };
  });
  const stableReport = { session: report.session ?? {}, ...report, accounts };
  if (parsed.json) {
    write(io, `${JSON.stringify(stableReport)}\n`);
  } else {
    const session = stableReport.session as Record<string, unknown>;
    const sessionTokens =
      typeof session.inputTokens === "number" || typeof session.outputTokens === "number"
        ? `tokens in ${session.inputTokens ?? 0} · out ${session.outputTokens ?? 0}`
        : "tokens unavailable";
    write(
      io,
      `Session\n  ${sessionTokens}\n${formatAccountUsageLimitsText(stableReport)}\n${formatPooledAccountsText(accounts)}`,
    );
  }
  return 0;
}

export type { AccountUsageLimitsSnapshot };
