// The command behind the Checkpoint blocks of "Share your agent, team or skill". `checkpoint.ts <step>`
// runs that step and prints what it prints, with no key and no network. Steps 1 and 3 run the real
// OpenAI provider code against replies served in OpenAI's wire format, answered by what each request
// asks (the translators run at once, so their order is not fixed). Step 2 and step 6 run on the
// step's own scripted model. Steps 4, 5 and 7 run the built CLI (step 7: omega hub check).
// `checkpoint.ts 3 --model-view` prints what the French translator was shown on its first request.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 1
import { MODELS } from "../../_shared/models.ts";
import { lastUserText, type RecordedRequest, withRoutedReplay } from "@future-agi/omega-core/testing";
import { main as step1 } from "./01-team.ts";
import { main as step2, replyTo } from "./02-no-key.ts";
import { main as step3 } from "./03-skill.ts";
import { main as step4 } from "./04-agent-files.ts";
import { main as step5 } from "./05-plugin.ts";
import { main as step6 } from "./06-record.ts";
import { main as step7 } from "./07-hub-entry.ts";

/** Run `run` with OpenAI's endpoint answered by the scripted replies of step 2. */
export function withRecordedReplies<T>(run: () => Promise<T>) {
  return withRoutedReplay(MODELS.openai, (view) => ({ text: replyTo(lastUserText(view)) }), run);
}

export const STEPS: Readonly<Record<string, () => Promise<{ result: unknown; requests?: readonly RecordedRequest[] }>>> = {
  "1": () => withRecordedReplies(() => step1()),
  "2": async () => ({ result: await step2() }),
  "3": () => withRecordedReplies(() => step3()),
  "4": async () => ({ result: await step4() }),
  "5": async () => ({ result: await step5() }),
  "6": async () => ({ result: await step6([]) }),
  "7": async () => ({ result: await step7() })
};

/** What the French translator was shown on its first request: the system prompt and the tools. */
export async function modelView(): Promise<string[]> {
  const log = console.log;
  console.log = () => {};
  try {
    const { requests } = await withRecordedReplies(() => step3());
    const french = requests.find((request) => lastUserText(request.view).startsWith("Translate into fr"));
    if (french === undefined) throw new Error("the French translator made no request");
    const tools = french.view.tools.length === 0 ? "(none)" : french.view.tools.join(", ");
    return [...`system: ${french.view.system}`.trimEnd().split("\n"), `tools: ${tools}`];
  } finally {
    console.log = log;
  }
}

export async function main(step = process.argv[2] ?? "1", flags: readonly string[] = process.argv.slice(3)) {
  if (step === "3" && flags.includes("--model-view")) {
    const lines = await modelView();
    for (const line of lines) console.log(line);
    return { result: lines };
  }
  const run = STEPS[step];
  if (run === undefined) throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(STEPS).join(", ")}.`);
  return run();
}

if (process.argv[1] === import.meta.filename) await main();
