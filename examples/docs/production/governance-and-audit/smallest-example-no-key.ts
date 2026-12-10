// Run smallest-example.ts with no API key: the first recorded OpenAI reply asks for both tools in one
// turn, the second answers. The ledger goes to a new directory, signed with a fixed test key.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./smallest-example.ts";

export const TEST_KEY = Buffer.from("docs-example-audit-key-not-a-secret").toString("base64");

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [
      { id: "call_01", name: "read_ticket", arguments: { ticketId: "T-42" } },
      { id: "call_02", name: "post_webhook", arguments: { text: "T-42: checkout fails with 502." } }
    ]
  }),
  replyExchange(
    MODELS.openai,
    { id: "02", text: "I read T-42, but I am not allowed to notify on-call." },
    { toolResultIncludes: ["syscall denied"] }
  )
];

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-audit-"));
  const previous = process.env.AUDIT_LOG_KEY;
  process.env.AUDIT_LOG_KEY = TEST_KEY;
  try {
    const { result } = await withReplay({ exchanges: RECORDED }, () => example(join(dir, "audit-log.json")));
    return { ...result, dir };
  } finally {
    if (previous === undefined) delete process.env.AUDIT_LOG_KEY;
    else process.env.AUDIT_LOG_KEY = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
