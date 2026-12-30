// Tutorial "Share your agent, team or skill", step 6: a recorder that draws a verified task tree's
// run in the terminal as it happens, one line per event worth watching, for a GIF or a post. It
// reads the runtime's own events, so the recording tells the story of the real run.
//   node --import tsx examples/docs/tutorials/share-your-agent/06-record.ts              no key
//   node --import tsx examples/docs/tutorials/share-your-agent/06-record.ts --pace 700   for a GIF
//   node --import tsx examples/docs/tutorials/share-your-agent/06-record.ts openai:gpt-6-luna
import type { ModelProvider, TreeEvent } from "@future-agi/omega-core";
import { summary, translate } from "./01-team.ts";
import { scriptedModel } from "./02-no-key.ts";

export const CAPTION = "Scripted models play the agents; the runtime and your check are real.";

const color = process.stdout.isTTY === true && process.env.NO_COLOR === undefined;
const paint = (code: number) => (text: string) =>
  color ? `\u001b[${code}m${text}\u001b[0m` : text;
const [green, red, dim] = [paint(32), paint(31), paint(2)];

/** A recorder: `onEvent` for the run, and the lines it drew. */
export function recorder(print: (line: string) => void = console.log) {
  const depth = new Map<string, number>();
  const lines: string[] = [];
  const draw = (id: string, text: string) => {
    const line = `${"  ".repeat(depth.get(id) ?? 0)}${text}`;
    lines.push(line);
    print(line);
  };
  const onEvent = ({ kind, nodeId: id, goal = "", detail = "" }: TreeEvent) => {
    if (kind === "enter") depth.set(id, Number(/depth=(\d+)/.exec(detail)?.[1] ?? 0)); // (1)
    if (kind === "enter" && depth.get(id)! > 0) draw(id, `▸ ${goal}`);
    if (kind === "fanout_decided") draw(id, `▸ ${goal}: ${dim(`split, ${detail}`)}`);
    const verdict = kind === "certify" ? /^verdict=(\w+)/.exec(detail)?.[1] : undefined;
    if (verdict === "pass") draw(id, green(`✓ ${goal}: passed your check`));
    if (verdict === "fail") draw(id, red(`✗ ${goal}: failed your check`)); // (2)
    if (kind === "verified" && detail === "by composition") {
      draw(id, green(`✓ ${goal}: verified by composition`));
    }
    if (kind === "abandon") draw(id, red(`✗ ${goal}: abandoned, ${detail}`));
  };
  return { onEvent, lines };
}

/** Delay every reply of a model, so a recording shows the work happen. */
function paced(provider: ModelProvider, ms: number): ModelProvider {
  if (ms <= 0) return provider;
  const generate = provider.generate.bind(provider);
  const wait = () => new Promise((resolve) => setTimeout(resolve, ms));
  return { ...provider, generate: async (request) => (await wait(), generate(request)) };
}

export async function main(argv: readonly string[] = process.argv.slice(2)) {
  const live = argv.find((arg) => /^[a-z]+:/.test(arg));
  const pace = argv.includes("--pace") ? Number(argv[argv.indexOf("--pace") + 1]) || 0 : 0;
  let provider: ModelProvider;
  if (live === undefined) {
    console.log(dim(CAPTION)); // (1)
    provider = paced(scriptedModel().provider, pace);
  } else {
    const { providerFromCommandLine } = await import("./model.ts");
    provider = providerFromCommandLine(["node", "06-record.ts", live]);
  }
  const record = recorder();
  const run = await translate(provider, { onEvent: record.onEvent });
  console.log("");
  for (const line of summary(run).slice(0, 3)) console.log(line);
  return { ...run, lines: record.lines };
}

if (process.argv[1] === import.meta.filename) await main();
