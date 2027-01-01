// The command behind the Checkpoint blocks of "Build a support desk". `checkpoint.ts <step>` runs
// that step's file against recorded OpenAI replies (no key, no network) and prints what the step
// prints. Step 5 also starts the Slack server on a loopback port and stands in for slack.com.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 1
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderFromModel } from "@future-agi/omega-core";
import { withReplay, type RecordedRequest, type ReplayExchange } from "@future-agi/omega-core/testing";
import { main as step1 } from "./01-look-up-orders.ts";
import { main as step2, refundsPaid } from "./02-gate-refunds.ts";
import { main as step3 } from "./03-triage.ts";
import { main as step4 } from "./04-remember.ts";
import { createSlackDesk, createSlackServer } from "./05-slack.ts";
import { REFUND_REQUEST, ROUTED_REFUND, STEP1, STEP2, STEP3, STEP4 } from "./replies.ts";
import { directMessage, postAsSlack, withFakeSlack, type SlackPost } from "./slack-fake.ts";

export const SIGNING_SECRET = "your-slack-signing-secret";

/** Run `run` with a file in a new temporary directory, and remove the directory afterwards. */
export async function withTempFile<T>(run: (file: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "support-desk-"));
  try {
    return await run(join(dir, "conversations.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Step 5: five deliveries to the Slack endpoint, then what the desk posted back to Slack. */
export async function slackCheckpoint() {
  const events: string[] = [];
  const { result: answers, posts } = await withTempFile((file) => withFakeSlack(async () => {
    const registry = createSlackDesk({
      signingSecret: SIGNING_SECRET,
      botToken: "xoxb-your-bot-token",
      customers: ["U0CUSTOMER"],
      file,
      provider: createProviderFromModel("openai:gpt-6-luna"),
      onEvent: (event) => events.push(`${event.kind} ${event.source.userId}`)
    });
    const server = createSlackServer(registry).listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/slack/events`;
    const refund = directMessage("U0CUSTOMER", "D0SUPPORT", REFUND_REQUEST, "1758700001.000100");
    try {
      // The registry answers 202 before the turn runs; settled() waits for the turn between deliveries.
      const post = async (label: string, body: object, secret?: string) => {
        const answer = await postAsSlack(url, body, secret);
        await registry.settled();
        return [label, answer] as const;
      };
      return [
        await post("url check", { type: "url_verification", challenge: "3eZbrw1aB" }, SIGNING_SECRET),
        await post("message from U0CUSTOMER", refund, SIGNING_SECRET),
        await post("the same event again", refund, SIGNING_SECRET),
        await post("message from U0STRANGER", directMessage("U0STRANGER", "D0OTHER", "Refund me.", "1758700002.000200"), SIGNING_SECRET),
        await post("unsigned request", refund)
      ];
    } finally {
      server.close();
    }
  }));
  for (const [label, answer] of answers) console.log(`${label.padEnd(24)} ${answer.status} ${JSON.stringify(answer.body)}`);
  for (const event of events) console.log(`gateway: ${event}`);
  for (const post of posts) console.log(`posted to ${post.channel}: ${post.text}`);
  return { answers, posts };
}

/** Each step's recorded replies and the function that runs it. */
export const STEPS: Readonly<Record<string, readonly [readonly ReplayExchange[], () => Promise<unknown>]>> = {
  "1": [STEP1, () => step1()],
  "2": [STEP2, () => step2()],
  "3": [STEP3, () => step3()],
  "4": [STEP4, () => withTempFile((file) => step4(undefined, file))],
  "5": [ROUTED_REFUND, slackCheckpoint]
};

export async function main(step = process.argv[2] ?? "1"): Promise<{ result: unknown; requests: readonly RecordedRequest[]; posts?: SlackPost[] }> {
  const entry = STEPS[step];
  if (entry === undefined) throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(STEPS).join(", ")}.`);
  refundsPaid.length = 0;
  const [exchanges, run] = entry;
  return withReplay({ exchanges }, run);
}

if (process.argv[1] === import.meta.filename) await main();
