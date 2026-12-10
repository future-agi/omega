// The smallest example on the "Customize the terminal agent" page: set how the chat looks and how it
// answers with slash commands, then ask a question and read what the model received. A scripted model
// answers on loopback so the request can be read; the chat and its prompt are real.
// Run from the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/customize.ts
import { readFileSync } from "node:fs";
import { ChatSession, at, makeWorkspace, type ChatRecord } from "./chat-driver.ts";
import { startScriptedModel } from "./scripted-model.ts";

export const SESSION = new URL("./customize.session", import.meta.url);
export const QUESTION = "What is left before the release?";

export function sessionLines(): string[] {
  return readFileSync(SESSION, "utf8").split("\n").filter((line) => line.trim().length > 0);
}

export async function main() {
  const ws = makeWorkspace();
  const model = await startScriptedModel([{ name: "answer", when: () => true, reply: () => ({ text: "- RELEASE.md" }) }]);
  const chat = ChatSession.start(ws, ["--backend", "gateway"], model.env);
  try {
    const receipts: { line: string; record: ChatRecord }[] = [];
    for (const line of sessionLines()) receipts.push({ line, record: await chat.command(line) });
    const config = await chat.command("/config");
    await chat.turn(QUESTION);
    // The message the model received for the question: the operator block, then what you typed.
    const message = model.exchanges.at(-1)!.request.lastUser;
    return { receipts, config, message };
  } finally {
    await chat.close();
    await model.close();
    ws.cleanup();
  }
}

/** One line per command: the command, then the setting its receipt reports. */
export function describe(run: Awaited<ReturnType<typeof main>>): string[] {
  const facts: Record<string, (record: ChatRecord) => string> = {
    "/theme": (record) => `theme ${at(record, "theme.theme")}, rich rendering ${at(record, "theme.richRendering")}`,
    "/statusline": (record) => `statusline ${at(record, "statusline.statusline")}`,
    "/personality": (record) => `personality ${at(record, "personality.personality")}`,
    "/output-style": (record) => `output style ${at(record, "output-style.outputStyle")}`,
    "/goal": (record) => `goal "${at(record, "goal.goal")}"`,
    "/side": (record) => `side notes ${JSON.stringify(at(record, "side.notes"))}`
  };
  const out = run.receipts.map(({ line, record }) => {
    const command = line.split(" ")[0]!;
    return `${command.padEnd(14)}${facts[command]!(record)}`;
  });
  const operator = at(run.config, "config.effective.operator") as Record<string, unknown>;
  out.push(
    `${"/config".padEnd(14)}theme ${operator["theme"]}, statusline ${operator["statusline"]}, ` +
      `personality ${operator["personality"]}, output style ${operator["outputStyle"]}`
  );
  return out;
}

/** The message as the model received it: the block the settings wrote, then the question. */
export function operatorBlock(message: string): string[] {
  return message.slice(message.indexOf("<operator-control-plane>")).split("\n");
}

if (process.argv[1] === import.meta.filename) {
  for (const line of describe(await main())) console.log(line);
}
