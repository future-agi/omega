// What the model sees when agent.ts runs: the web_search tool as the first request offers it, and
// the tool result the second request sends back. Printed from the requests the replay recorded.
import { main as noKey } from "./agent-no-key.ts";

/** Break text into lines of at most `width` characters, at spaces. */
function wrap(text: string, width = 96): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line.length > 0 && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line.length > 0 ? `${line} ${word}` : word;
    }
  }
  if (line.length > 0) lines.push(line);
  return lines;
}

export async function main() {
  const log = console.log;
  console.log = () => {}; // the example's own lines are not part of this view
  const { requests } = await noKey().finally(() => {
    console.log = log;
  });
  const offered = (requests[0]!.body.tools as { name: string; description: string; parameters: unknown }[])[0]!;
  const lines = [
    `tool: ${offered.name}`,
    "description:",
    ...wrap(offered.description).map((line) => `  ${line}`),
    "parameters:",
    ...JSON.stringify(offered.parameters, null, 2).split("\n").map((line) => `  ${line}`),
    "tool result sent back:",
    ...JSON.stringify(JSON.parse(requests[1]!.view.toolResults[0]!.output), null, 2)
      .split("\n")
      .map((line) => `  ${line}`)
  ];
  for (const line of lines) console.log(line);
  return { requests, lines };
}

if (process.argv[1] === import.meta.filename) await main();
