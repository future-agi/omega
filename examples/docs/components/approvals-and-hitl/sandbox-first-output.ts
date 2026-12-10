// The command behind the "Ask the sandbox first" output block. The recorded model asks for three
// command lines; the stand-in person declines what they are asked. Prints, per line, whether a person
// was asked and what the model read. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/approvals-and-hitl/sandbox-first-output.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./sandbox-first.ts";

const MODEL = "openai:gpt-4o-mini";
export const LINES = [
  "echo hello",
  "echo checking && curl -s https://status.example.test",
  'eval "$SAVED_COMMAND"'
];

export const RECORDED = [
  replyExchange(MODEL, {
    id: "01",
    toolCalls: LINES.map((line, index) => ({ id: `call_${index + 1}`, name: "run_shell", arguments: { line } }))
  }),
  replyExchange(MODEL, { id: "02", text: "Said hello. The status fetch and the saved command were refused." })
];

export async function main(): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), "omega-docs-sandbox-first-"));
  const asked: string[] = [];
  try {
    const { requests } = await withReplay({ exchanges: RECORDED }, () =>
      example(root, async (request, why) => {
        asked.push(`${String(request.arguments.line)} (${why.join("; ")})`);
        return false;
      })
    );
    const lines = LINES.flatMap((line, index) => [
      `$ ${line}`,
      `  model reads: ${requests[1]!.view.toolResults[index]!.output}`
    ]);
    return [...lines, "", "person asked about:", ...asked.map((entry) => `  ${entry}`)];
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
