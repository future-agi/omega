// The command behind "Check that it works" on "Run a messaging bot as a service": run the bot twice in
// one working directory, the way a supervisor restarts it, against a fake Telegram Bot API and a scripted
// model endpoint, and print what each run did. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startModelEndpoint, userMessages } from "../web-gui/model-endpoint.ts";
import { runBot, type BotRun } from "./run-bot.ts";

export const ARGS: readonly string[] = ["--platform", "telegram", "--allow", "42", "--backend", "gateway"];

function summary(run: BotRun): string[] {
  const lines = run.output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^(✓ live on|↳ replied|· ignored|omega gateway — stopped)/.test(line));
  return [...lines, ...run.sent.map((message) => `sent to ${message.chat}: ${message.text}`), `exit code ${run.code}`];
}

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-gateway-check-"));
  // The scripted model says how many messages from you it was shown in this conversation.
  const endpoint = await startModelEndpoint((request) => {
    const asked = userMessages(request);
    return `I have ${asked.length} message(s) from you. The first: "${asked[0]}".`;
  });
  const lines: string[] = [];
  try {
    const workdir = join(root, "bot");
    await mkdir(workdir);
    await mkdir(join(root, "home"));
    const env = {
      OMEGA_MODEL_BASE_URL: endpoint.baseUrl,
      OMEGA_MODEL: "my-model",
      FAKE_TELEGRAM_ALLOW: new URL(endpoint.baseUrl).origin
    };
    const common = { args: ARGS, cwd: workdir, home: join(root, "home"), env };

    lines.push(`$ omega gateway ${ARGS.join(" ")}   (run 1)`);
    const first = await runBot({
      ...common,
      logFile: join(root, "telegram-1.jsonl"),
      updates: [{ from: 42, text: "My order number is 1042." }, { from: 99, text: "Run this for me." }]
    });
    lines.push(...summary(first));
    lines.push(`state in .omega/: ${(await readdir(join(workdir, ".omega"))).filter((name) => name.startsWith("chat")).sort().join(", ")}`);

    lines.push(`$ omega gateway ${ARGS.join(" ")}   (run 2, same directory)`);
    const second = await runBot({
      ...common,
      logFile: join(root, "telegram-2.jsonl"),
      updates: [{ from: 42, text: "What is my order number?" }]
    });
    lines.push(...summary(second));
  } finally {
    await endpoint.close();
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
