// The command behind "Check that it works" on "Pair users with a bot": run the bot against a stand-in
// Telegram Bot API, in a throwaway gateway home. A stranger writes, the owner approves the code with
// the real `omega gateway approve` in another process, and the stranger writes again. The one model
// turn is a recorded OpenAI response, so no key and no network are needed. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { installPlatformFake, type PlatformFake } from "./fake-platforms.ts";
import { main as startBot } from "./pair-users-with-a-bot.ts";

export const OMEGA_BIN = join(import.meta.dirname, "../../../../../packages/cli/dist/index.js");
export const ANSWER = "You are on the Team plan: 5 seats, renews on 1 October.";
export const ANA = { from: 777, username: "ana" };

export const fixture: ReplayFixture = {
  exchanges: [replyExchange(MODELS.openai, { id: "01", text: ANSWER }, { userIncludes: ["what plan am I on?"] })]
};

/** Run the real CLI in another process, against the same gateway home. */
export async function omegaGateway(home: string, args: readonly string[]) {
  const env = { PATH: process.env.PATH ?? "", HOME: join(home, "owner"), OMEGA_HOME: home, OMEGA_NO_UPDATE_CHECK: "1" };
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [OMEGA_BIN, "gateway", ...args], { env });
    return { code: 0, stdout };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string };
    return { code: failed.code ?? 1, stdout: failed.stdout ?? "" };
  }
}

export const codeIn = (text: string | undefined) => /this code: ([A-Z0-9]{6})\./.exec(text ?? "")?.[1];

/** Run `steps` with the bot polling a stand-in Telegram, in a new gateway home. */
export async function withPairingBot<T>(steps: (bot: PlatformFake, home: string) => Promise<T>) {
  const home = await mkdtemp(join(tmpdir(), "omega-pairing-"));
  const previousHome = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = home; // the file stores read $OMEGA_HOME
  const telegram = installPlatformFake();
  const poller = await startBot("123456:DEMO-TOKEN");
  try {
    return await steps(telegram, home);
  } finally {
    poller.stop();
    telegram.restore();
    if (previousHome === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
}

export async function main() {
  const log = console.log;
  const lines: string[] = [];
  console.log = () => {}; // the bot's own start-up line is not part of the check
  const run = await withReplay(fixture, () =>
    withPairingBot(async (telegram, home) => {
      telegram.telegram({ ...ANA, text: "hi, what plan am I on?" });
      await telegram.waitFor("sendMessage", 1);
      const code = codeIn(telegram.telegramSent()[0]);
      lines.push(`ana (777) -> hi, what plan am I on?`, `bot -> ${telegram.telegramSent()[0]!.replace(code!, "<code>")}`);

      const approve = await omegaGateway(home, ["approve", code!, "--account", "acct-ana"]);
      lines.push(`$ omega gateway approve <code> --account acct-ana`, approve.stdout.trimEnd());

      telegram.telegram({ ...ANA, text: "what plan am I on?" });
      await telegram.waitFor("sendMessage", 2);
      lines.push(`ana (777) -> what plan am I on?`, `bot -> ${telegram.telegramSent()[1]}`);
      return { code, approve, sent: telegram.telegramSent() };
    })
  ).finally(() => {
    console.log = log;
  });
  for (const line of lines) console.log(line);
  return { ...run.result, requests: run.requests, lines };
}

if (process.argv[1] === import.meta.filename) await main();
