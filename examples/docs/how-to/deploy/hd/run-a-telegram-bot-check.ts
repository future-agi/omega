// The command behind "Check that it works" on "Run a Telegram bot": run the built `omega gateway`
// twice against a stand-in Telegram Bot API (cookbook 64's, loaded into the CLI process), with the
// offline echo backend. The first run allows a placeholder id, so it prints the id of the user who
// wrote; the second allows that id and answers. No token, no key and no network are needed. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const OMEGA_BIN = join(import.meta.dirname, "../../../../../packages/cli/dist/index.js");
const FAKE_TELEGRAM = join(import.meta.dirname, "../../../../cookbook/64-telegram-dm-bot/fake-telegram-bot-api.mjs");

export interface BotRun {
  readonly code: number | null;
  readonly output: string;
  /** Every Bot API call the bot made: `{ method, body }`. */
  readonly calls: { method?: string; body?: { chat_id?: string; text?: string } }[];
}

/**
 * Start `omega gateway <args>` in `dir/work`, deliver `messages`, and stop it with SIGTERM once each is
 * handled. With no messages, wait for the command to exit by itself (a refusal to start). A message
 * without `chat` is a DM; with `chat: { id, type }` it comes from that group or channel.
 */
export async function runBot(
  dir: string,
  args: readonly string[],
  messages: { from: number; text: string; chat?: { id: number; type: string } }[],
  env: Record<string, string> = {}
) {
  const log = join(dir, `telegram-${Date.now()}.jsonl`);
  // The bot works in `dir/work`, beside the home, so its Omega home (`dir/home/.omega`) is outside the working directory.
  await mkdir(join(dir, "work"), { recursive: true });
  const child = spawn(process.execPath, ["--import", FAKE_TELEGRAM, OMEGA_BIN, "gateway", ...args], {
    cwd: join(dir, "work"),
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: join(dir, "home"),
      NODE_NO_WARNINGS: "1",
      OMEGA_NO_UPDATE_CHECK: "1",
      TELEGRAM_BOT_TOKEN: "123456:FAKE-TOKEN",
      FAKE_TELEGRAM_LOG: log,
      FAKE_TELEGRAM_UPDATES: JSON.stringify(messages),
      ...env
    }
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const closed = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  const started = Date.now();
  while (child.exitCode === null) {
    const handled = (output.match(/↳ replied to|ignored a message/g) ?? []).length;
    const replies = (output.match(/↳ replied to/g) ?? []).length;
    const sent = existsSync(log) ? (readFileSync(log, "utf8").match(/"method":"sendMessage"/g) ?? []).length : 0;
    if (messages.length > 0 && handled >= messages.length && sent >= replies) break;
    if (Date.now() - started > 60_000) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (child.exitCode === null) child.kill("SIGTERM");
  const code = await closed;
  const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  return { code, output, calls } as BotRun;
}

const shown = (run: BotRun) =>
  run.output
    .split("\n")
    .filter((line) => /^\s*(✓ live on|↳ replied|· ignored|omega gateway — stopped)/.test(line))
    .map((line) => line.trimEnd());

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-telegram-"));
  await mkdir(join(dir, "home"));
  const lines: string[] = [];
  try {
    const find = ["--platform", "telegram", "--allow", "1", "--backend", "echo"];
    lines.push(`$ omega gateway ${find.join(" ")}`);
    const first = await runBot(dir, find, [{ from: 42, text: "hello" }]);
    lines.push(...shown(first), `exit code ${first.code}`);

    const serve = ["--platform", "telegram", "--allow", "42", "--backend", "echo"];
    lines.push(`$ omega gateway ${serve.join(" ")}`);
    const second = await runBot(dir, serve, [{ from: 42, text: "hello bot" }]);
    lines.push(...shown(second), `exit code ${second.code}`);
    for (const call of second.calls.filter((c) => c.method === "sendMessage")) {
      lines.push(`the bot sent ${call.body?.chat_id}: ${call.body?.text}`);
    }
    for (const line of lines) console.log(line);
    return { first, second, lines };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
