// The `omega gateway` transcripts of the Channels and gateway troubleshooting page: the checks that
// run before the bot connects to Telegram, so no case reaches the network. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <case>
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve("packages/cli/dist/index.js");

/** Each case: the arguments, and whether the shell has a bot token. */
export const CASES: Readonly<Record<string, { readonly args: string; readonly token: boolean }>> = {
  "no-token": { args: "--platform telegram --allow 123456789", token: false },
  "no-allow": { args: "--platform telegram", token: true },
  "session-two-ids": { args: "--platform telegram --allow 123456789 --allow 987654321 --session my-chat", token: true },
  "allow-all": { args: "--platform telegram --allow-all", token: true },
  platform: { args: "--platform slack --allow U024BE7LH", token: true }
};

export function main(name = "no-token"): { transcript: string; status: number } {
  const entry = CASES[name];
  if (entry === undefined) throw new Error(`Unknown case ${name}; known: ${Object.keys(CASES).join(", ")}`);
  const dir = mkdtempSync(join(tmpdir(), "omega-hl2-gateway-"));
  try {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "", HOME: dir, OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1" };
    if (entry.token) env.TELEGRAM_BOT_TOKEN = "123456:placeholder-token";
    const run = spawnSync(process.execPath, [CLI, "gateway", ...entry.args.split(" ")], { cwd: dir, encoding: "utf8", env });
    const command = `${entry.token ? "TELEGRAM_BOT_TOKEN=<token> " : ""}omega gateway ${entry.args}`;
    const output = `${run.stdout}${run.stderr}`.trimEnd();
    return { transcript: `$ ${command}\n${output}\n(exit status ${run.status})`, status: run.status ?? 1 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log(main(process.argv[2]).transcript);
