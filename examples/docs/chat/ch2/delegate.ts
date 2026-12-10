// The smallest example on the background tasks page: on the offline echo backend, list the chat's
// sub-agents, hand one a task in the foreground, start one in the background, and read the lane back.
// Run from the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/delegate.ts
import { readFileSync } from "node:fs";
import { ChatSession, at, makeWorkspace, type ChatRecord } from "./chat-driver.ts";

export const SESSION = new URL("./delegate.session", import.meta.url);

export function sessionLines(): string[] {
  return readFileSync(SESSION, "utf8").split("\n").filter((line) => line.trim().length > 0);
}

interface Lane {
  readonly id: string;
  readonly agent: string;
  readonly status: string;
  readonly result?: string;
}

/** Run the session; before `/tasks`, wait until no lane is still running, so the output is stable. */
export async function main() {
  const ws = makeWorkspace({ files: { "README.md": "# sum\n\nAdds numbers.\n" } });
  const chat = ChatSession.start(ws, ["--backend", "echo"]);
  try {
    const receipts: { line: string; record: ChatRecord }[] = [];
    for (const line of sessionLines()) {
      let record = await chat.command(line);
      for (let tries = 0; line === "/tasks" && tries < 50; tries += 1) {
        if (!(at(record, "tasks") as Lane[]).some((lane) => lane.status === "running")) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
        record = await chat.command(line);
      }
      receipts.push({ line, record });
    }
    return receipts;
  } finally {
    await chat.close();
    ws.cleanup();
  }
}

/** One line per command, with the fields the page talks about. */
export function describe(line: string, record: ChatRecord): string {
  const command = line.split(" ").slice(0, 2).join(" ");
  if (line === "/agents") {
    const roster = at(record, "agents.roster") as { id: string; scope: string }[];
    return `${command}: ${roster.map((agent) => `${agent.id} (${agent.scope})`).join(", ")}`;
  }
  if (line.startsWith("/delegate")) {
    return `${command}: ${at(record, "delegate.status")}, scope ${at(record, "delegate.target.scope")}, ` +
      `result "${at(record, "delegate.result")}"`;
  }
  if (line.startsWith("/background")) {
    return `${command}: started ${at(record, "background.id")}, scope ${at(record, "background.scope")}, ` +
      `artifact only ${at(record, "background.artifactOnly")}`;
  }
  const lanes = at(record, "tasks") as Lane[];
  return `${command}: ${lanes.map((lane) => `${lane.id} ${lane.agent} ${lane.status}`).join(", ")}`;
}

if (process.argv[1] === import.meta.filename) {
  for (const { line, record } of await main()) console.log(describe(line, record));
}
