// The "Script the chat" example on the slash commands page: pipe a file of slash commands into
// `omega chat --json` on the offline echo backend and read one JSON receipt per command. Run from the
// repository root, it prints one line per command with the fields the page talks about:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/inspect.ts
import { readFileSync } from "node:fs";
import { ChatSession, at, makeWorkspace, type ChatRecord } from "./chat-driver.ts";

export const SESSION = new URL("./inspect.session", import.meta.url);

/** The commands in the session file, one per line. */
export function sessionLines(): string[] {
  return readFileSync(SESSION, "utf8").split("\n").filter((line) => line.trim().length > 0);
}

/** One line per receipt: the command, then what it reported. */
export function describe(line: string, record: ChatRecord): string {
  const facts: Record<string, () => string> = {
    "/model": () => `model ${at(record, "model.current.model")}, backend ${at(record, "model.current.backend")}`,
    "/mode": () => `mode ${at(record, "mode.mode")}: ${at(record, "mode.description")}`,
    "/permissions": () =>
      `sandbox enabled ${at(record, "permissions.sandbox.enabled")}, ` +
      `file tools ${at(record, "permissions.sandbox.enforcement.fileTools.pathConfinement")}`,
    "/privacy": () => `telemetry ${at(record, "privacy.telemetry")}, phone home ${at(record, "privacy.phoneHome")}`,
    "/route": () => `route ${at(record, "workflowRoute.mode")}`,
    "/cost": () => `${at(record, "cost.inputTokens")} input tokens, ${at(record, "cost.outputTokens")} output tokens`
  };
  const command = line.split(" ")[0]!;
  return `${line.padEnd(12)} ${facts[command]?.() ?? JSON.stringify(record)}`;
}

export async function main() {
  const ws = makeWorkspace();
  const chat = ChatSession.start(ws, ["--backend", "echo"]);
  try {
    const receipts: { line: string; record: ChatRecord }[] = [];
    for (const line of sessionLines()) receipts.push({ line, record: await chat.command(line) });
    return receipts;
  } finally {
    await chat.close();
    ws.cleanup();
  }
}

if (process.argv[1] === import.meta.filename) {
  for (const { line, record } of await main()) console.log(describe(line, record));
}
