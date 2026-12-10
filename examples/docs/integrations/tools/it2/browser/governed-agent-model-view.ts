// What the model sees when governed-agent.ts runs: the tools the first request offers, the page as
// the first tool result describes it, and the refusal the second call returns. Printed from the
// requests the replay recorded, with the fixture site's port masked.
import { main as noKey } from "./governed-agent-no-key.ts";

const mask = (text: string) => text.replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>");

export async function main() {
  const log = console.log;
  console.log = () => {}; // the example's own lines are not part of this view
  const { requests } = await noKey().finally(() => {
    console.log = log;
  });
  const page = JSON.parse(requests[1]!.view.toolResults[0]!.output) as {
    title: string;
    textPreview: string;
    interactiveControls: { items: { label: string; role: string }[] };
    accessibilitySnapshot: string;
  };
  const refusal = requests[2]!.view.toolResults.at(-1)!.output;
  const lines = [
    `tools offered: ${requests[0]!.view.tools.join(", ")}`,
    "browser_open result (selected fields):",
    `  title: ${page.title}`,
    `  textPreview: ${JSON.stringify(page.textPreview)}`,
    `  interactiveControls: ${page.interactiveControls.items.map((c) => `${c.role} "${c.label}"`).join(", ")}`,
    "  accessibilitySnapshot:",
    ...mask(page.accessibilitySnapshot).split("\n").map((line) => `    ${line}`),
    `second browser_open result: ${refusal}`
  ];
  for (const line of lines) console.log(line);
  return { requests, lines };
}

if (process.argv[1] === import.meta.filename) await main();
