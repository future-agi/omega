// The command behind the durable inbox output block: durable-inbox.ts against recorded OpenAI replies,
// with the store in a temporary directory. Request ids are random, so they print as <id>. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/approvals-and-hitl/durable-inbox-output.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./durable-inbox.ts";

const MODEL = "openai:gpt-4o-mini";

/** One run's two model calls: the deploy call, then the report. */
export function recordedRun(id: string, text: string) {
  return [
    replyExchange(MODEL, { id: `${id}a`, toolCalls: [{ id: "call_01", name: "deploy", arguments: { version: "2.4.0" } }] }),
    replyExchange(MODEL, { id: `${id}b`, text })
  ];
}

export const RECORDED = [
  ...recordedRun("01", "The deploy is waiting for approval."),
  ...recordedRun("02", "2.4.0 is deployed to production.")
];

const mask = (text: string) => text.replace(/perm_(req|grant)_[\w-]+/g, "<id>");

export async function main(): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-durable-inbox-"));
  try {
    const { result } = await withReplay({ exchanges: RECORDED }, () => example(join(dir, "tool-permissions.json")));
    const [refused] = result.first.toolResults;
    const [ran] = result.second.toolResults;
    return [
      `run 1: ${refused!.name} ok=${refused!.ok}: ${mask(refused!.error ?? "")}`,
      `queued: ${result.pending.toolName} ${JSON.stringify(result.pending.arguments)} ` +
        `status=${result.pending.status} permissions=${result.pending.permissions.map((p) => p.id).join(",")}`,
      `run 2: ${ran!.name} ok=${ran!.ok}: ${JSON.stringify(ran!.content)}`
    ];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
