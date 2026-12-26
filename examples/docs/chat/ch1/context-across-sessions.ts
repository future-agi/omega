// What the model sees after a restart, shown on chat/sessions-and-context. A scripted model on
// 127.0.0.1 plays the provider (`--backend gateway`), so the requests the chat really sends can be
// read. The first process is told a fact and the model saves it with the chat's `remember` tool; a
// second process resumes the session with --continue and asks about it. The transcript shows both
// turns and what the second process's first request carried: the project's AGENTS.md, the restored
// turns, the new message and, behind it, the recalled memory. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/context-across-sessions.ts
import { cleanEnv, omega, records, sandbox } from "./chat-cli.ts";
import { gatewayEnv, startScriptedModel, textOf, withoutReminders, type SeenRequest } from "./scripted-model.ts";

export const AGENTS_MD = "# Project rules\nUse pnpm, never npm.\n";
export const FACT = "Releases ship on Fridays after the smoke test.";

/** The line of `text` that contains `needle`, trimmed; empty when absent. */
function lineWith(text: string, needle: string): string {
  return text.split("\n").find((line) => line.includes(needle))?.trim() ?? "";
}

export function describeRequest(request: SeenRequest): string[] {
  const system = request.messages.filter((m) => m.role === "system").map((m) => textOf(m.content)).join("\n");
  const asked = textOf(request.messages.at(-1)?.content);
  const memoryLine = asked.split("\n").find((line) => line.includes("[mem:") && line.endsWith(FACT))?.trim() ?? "";
  const memory = memoryLine.replace(/\[mem:mem_[\w-]+\]/, "[mem:<id>]").replace(/recorded-at=\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "recorded-at=<time>").replace(/ t=\d{4}-\d{2}-\d{2}\b/g, " t=<date>");
  return [
    `  system prompt, from AGENTS.md: ${lineWith(system, "Use pnpm")}`,
    ...request.messages
      .filter((m) => m.role === "user" || m.role === "assistant")
      .map((m) => `  ${m.role}: ${withoutReminders(textOf(m.content))}`),
    `  behind that message, recalled memory: ${memory}`
  ];
}

export async function main() {
  const box = sandbox({ files: { "AGENTS.md": AGENTS_MD } });
  const model = await startScriptedModel({
    "Remember that": [{ tool: "remember", args: { fact: FACT } }, { text: "Noted: releases ship on Fridays." }],
    "When do we ship": [{ text: "On Fridays, after the smoke test." }]
  });
  try {
    const env = cleanEnv(box.home, gatewayEnv(model));
    const run = (args: string[], input: string) =>
      omega(["chat", "--backend", "gateway", "--json", ...args], { cwd: box.project, env, input });
    const first = await run(["--trust-directory", "trusted"], `${FACT} Remember that.\n`);
    const firstTurn = records(first.stdout).find((r) => r.turn === 1)!;
    const before = model.requests.length;
    const second = await run(["--continue"], "When do we ship?\n");
    const secondTurn = records(second.stdout).find((r) => r.turn === 1)!;
    const resumed = model.requests.slice(before).find((r) => r.toolNames.length > 0)!;
    const lines = [
      "first process:",
      ...firstTurn.toolResults.map((r: { name: string; ok: boolean }) => `  tool ${r.name} -> ${r.ok ? "ok" : "refused"}`),
      `  reply: ${firstTurn.content}`,
      "second process (--continue):",
      `  reply: ${secondTurn.content}`,
      "what the model received on the second process's first request:",
      ...describeRequest(resumed)
    ];
    for (const line of lines) console.log(line);
    return { lines, resumed, firstTurn, secondTurn };
  } finally {
    await model.close();
    box.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
