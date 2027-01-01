// Challenge 2 of the research-assistant tutorial: a claim is promoted only when its quote is on
// the page AND the page is on a site you trust. Each rule is its own check in the receipt, so a
// rejected claim's receipt says which rule failed.
import {
  createGroundTruthReceipt,
  createMemoryEventLog,
  createOmega,
  createProviderFromModel,
  decidePromotion,
  type MemoryEventLog,
  type WebFetchPort
} from "@future-agi/omega-core";
import { QUESTION, liveWeb, researchTools } from "../01-researcher.ts";
import { PARTS, researcher, researchWorkflow } from "../02-fan-out.ts";
import { SCOPE, claimTool } from "../03-verified-claims.ts";

export const TRUSTED_SITES = ["sqlite.org", "www.postgresql.org"];

const squash = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

export async function verifyFromTrustedSites(log: MemoryEventLog, pages: WebFetchPort) {
  const outcomes = [];
  for (const event of log.list()) {
    if (event.kind !== "claim" || log.effectiveTier(event.id) !== "unverified") continue;
    const { url, quote } = event.content?.data as { url: string; quote: string };
    const trusted = TRUSTED_SITES.includes(new URL(url).hostname);
    const page = await pages.fetchPage(url, { maxChars: 50_000 }).catch(() => undefined);
    const found = page !== undefined && squash(page.text).includes(squash(quote));
    const subject = { kind: "memory", id: event.id };
    const receipt = createGroundTruthReceipt({
      subject,
      verifier: { id: "quote-checker", kind: "execution", trustTier: "strong", independent: true },
      checks: [
        {
          id: "trusted-site",
          status: trusted ? "passed" : "failed",
          assertions: [`${url} is on a trusted site`]
        },
        {
          id: "quote-on-page",
          status: found ? "passed" : "failed",
          assertions: [`the page contains "${quote}"`]
        }
      ]
    });
    const producer = { id: event.producer.id };
    const decision = decidePromotion({ subject, producer, receipts: [receipt] });
    if (decision.decision === "promote") {
      log.append({
        kind: "promote",
        scope: SCOPE,
        producer: { id: "quote-checker", source: "runtime" },
        targetEventId: event.id,
        promotionDecision: decision
      });
    }
    const failed = receipt.checks.filter((check) => check.status === "failed").map((c) => c.id);
    outcomes.push({ claim: event.content?.text ?? "", decision: decision.decision, failed });
  }
  return outcomes;
}

export async function main(model = "openai:gpt-6-luna", web = liveWeb()) {
  const log = createMemoryEventLog();
  const tools = [...researchTools(web), claimTool(log)];
  const researchers = Object.entries(PARTS).map(([id, part]) =>
    researcher(id, `${part} Record each finding with record_claim before you answer.`, model, tools)
  );
  const app = createOmega({ providers: [createProviderFromModel(model)], toolConcurrency: 4 });
  await app.runWorkflow(researchWorkflow(researchers), QUESTION);
  const outcomes = await verifyFromTrustedSites(log, web.pages);
  for (const { decision, claim, failed } of outcomes) {
    const why = failed.length > 0 ? ` (failed: ${failed.join(", ")})` : "";
    console.log(`${decision}: ${claim}${why}`);
  }
  return outcomes;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
