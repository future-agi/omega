// The Telegram bot as a live process: `omega gateway` against a fake Telegram Bot API (the preload
// cookbook 64 uses), with the keyless echo model. `stranger`: a message from a user who is not on the
// allowlist is ignored. `rejected`: Telegram refuses the token. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <stranger|rejected>
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBot } from "../../../../deploy/gateway-bot/run-bot.ts";

export const ARGS = ["--platform", "telegram", "--allow", "42", "--backend", "echo"] as const;

export async function main(name: "stranger" | "rejected" = "stranger"): Promise<string[]> {
  const root = await mkdtemp(join(tmpdir(), "omega-hl2-bot-"));
  try {
    await mkdir(join(root, "bot"));
    await mkdir(join(root, "home"));
    const run = await runBot({
      args: ARGS,
      cwd: join(root, "bot"),
      home: join(root, "home"),
      logFile: join(root, "telegram.jsonl"),
      updates: name === "stranger" ? [{ from: 99, text: "Hello?" }] : [],
      ...(name === "rejected" ? { env: { FAKE_TELEGRAM_REJECT: "1" } } : {})
    });
    const lines = run.output
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /^(✓ live on|· ignored|↳ replied|✗ )/.test(line));
    const outcome = name === "rejected" ? `(exit status ${run.code})` : `messages sent: ${run.sent.length}`;
    return [`$ omega gateway ${ARGS.join(" ")}`, ...lines, outcome];
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) {
  console.log((await main(process.argv[2] === "rejected" ? "rejected" : "stranger")).join("\n"));
}
