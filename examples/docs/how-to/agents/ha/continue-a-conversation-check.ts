// The "Check that it works" command of how-to/agents/continue-a-conversation: runs the page's main()
// in a temporary directory against two recorded OpenAI replies, then prints what the model was sent
// on the second request, which came from a new app. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as twoRequests } from "./continue-a-conversation.ts";

export const FIRST_ANSWER = "Noted: your order number is A-1042.";
export const SECOND_ANSWER = "You mentioned order A-1042.";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", text: FIRST_ANSWER }, { userIncludes: ["A-1042"] }),
  replyExchange(MODELS.openai, { id: "02", text: SECOND_ANSWER }, { userIncludes: ["A-1042", "Which order"] })
];

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-docs-conversations-"));
  try {
    const { result, requests } = await withReplay({ exchanges: RECORDED }, () => twoRequests(dir));
    console.log("the second request sent:");
    for (const message of requests[1]!.view.messages) console.log(`  ${message.role}: ${message.text}`);
    const saved = JSON.parse(await readFile(join(dir, "c-42.json"), "utf8")) as unknown[];
    console.log(`c-42.json holds ${saved.length} messages`);
    return { ...result, requests, saved };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
