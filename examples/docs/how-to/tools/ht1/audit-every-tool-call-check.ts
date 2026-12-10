// The command behind "Check that it works" on the how-to "Audit every tool call". In a temporary
// directory, with a fixed signing key, it runs the how-to's agent against two recorded OpenAI turns
// (one that calls all three tools, then the answer), then lists the refusals with the built `omega`
// CLI. Timestamps and entry ids change on every run, so they print as <time> and <entry-id>. From
// the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/audit-every-tool-call-check.ts
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main as task } from "./audit-every-tool-call.ts";
import { omega } from "./omega-cli.ts";

/** A fixed key for the check only. Use a random 32-byte key of your own. */
export const CHECK_KEY = Buffer.alloc(32, 7).toString("base64");

export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, {
      id: "01",
      toolCalls: [
        { id: "call_1", name: "read_ticket", arguments: { ticketId: "T-42" } },
        { id: "call_2", name: "post_webhook", arguments: { text: "T-42: EU checkout is down." } },
        { id: "call_3", name: "draft_reply", arguments: { text: "We are on it." } }
      ]
    }, { tools: ["read_ticket", "post_webhook", "draft_reply"] }),
    replyExchange(MODELS.openai, { id: "02", text: "Reply drafted; on-call could not be notified." }, {
      toolResultIncludes: ["syscall denied"]
    })
  ]
};

export function mask(text: string): string {
  return text
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "<time>")
    .replace(/audit-\d{12}-[0-9a-f]{12}/g, "<entry-id>")
    .trimEnd();
}

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-ht1-audit-"));
  const home = join(dir, "home");
  mkdirSync(home);
  const previous = process.env.AUDIT_LOG_KEY;
  process.env.AUDIT_LOG_KEY = CHECK_KEY;
  try {
    const run = await withReplay(fixture, () => task(join(dir, ".omega", "audit-log.json")));
    const listed = omega(["audit", "logs", "list", "--decision", "deny"], dir, home);
    console.log("$ omega audit logs list --decision deny");
    console.log(mask(listed.stdout));
    return { ...run, listed };
  } finally {
    if (previous === undefined) delete process.env.AUDIT_LOG_KEY;
    else process.env.AUDIT_LOG_KEY = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
