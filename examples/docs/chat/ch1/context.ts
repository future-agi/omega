// Context you add and lessons that last, shown on chat/sessions-and-context. Offline, on the echo
// backend, whose reply repeats your message as the model got it, so the transcript shows the file a
// message mentions. A pinned file goes ahead of the conversation (packages/cli/src/chat/pinned-turn.ts). A second session in the same project lists the convention the first one learned.
// Prints one digest line per record. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/context.ts
import { cleanEnv, omega, records, sandbox } from "./chat-cli.ts";

export const README = "# Billing service\nIssues invoices every Monday.\n";

type Rec = Record<string, any>;

function digest(record: Rec): string[] {
  if (record.pin) return record.pin.added.map((p: Rec) => `  pinned ${p.path} (${p.mode})`);
  if (typeof record.turn === "number" && record.learned) return [`  learned: ${record.learned.convention}`];
  if (typeof record.turn === "number") {
    return ["  the reply (echo repeats your message as the model got it):", ...record.content.split("\n").map((l: string) => `  | ${l}`.trimEnd())];
  }
  if (record.command === "learned") {
    return record.conventions.map((c: Rec) => `  ${c.convention}  (${c.provenanceClass}, gate: ${c.gateDecision})`);
  }
  if (record.command === "memory") return [`  ${record.summary}`];
  return [];
}

export async function main() {
  const box = sandbox({ files: { "README.md": README } });
  const env = cleanEnv(box.home);
  const lines: string[] = [];
  const session = async (header: string, input: string[]) => {
    const run = await omega(["chat", "--backend", "echo", "--json"], { cwd: box.project, env, input: `${input.join("\n")}\n` });
    lines.push(header);
    const all = records(run.stdout).filter((r) => r.pin || typeof r.turn === "number" || r.command === "learned" || r.command === "memory");
    input.forEach((line, index) => lines.push(`> ${line}`, ...digest(all[index] ?? {})));
    return all;
  };
  try {
    await session("$ omega chat --backend echo --json    # first session", [
      "/add README.md",
      "@README.md what does this say?",
      "/learn always use pnpm, never npm"
    ]);
    await session("$ omega chat --backend echo --json    # a new session in the same project", ["/learned", "/memory"]);
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    box.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
