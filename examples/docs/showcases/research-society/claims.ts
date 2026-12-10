// Claims the society may rely on. A researcher records a claim with the words it quotes and the
// page it quotes; the claim is unverified until a check that runs as its own process finds the
// quote in that page and every number of the claim in the quote. Only then is it promoted, and
// only promoted claims reach the reviewer and the report.
import { createMemoryScopeRef, tool, type HarnessHandle } from "@omega/core";

export const SCOPE = createMemoryScopeRef({
  id: "workspace:norhaven",
  scope: "workspace",
  workspaceId: "norhaven"
});

// The check. It reads the saved pages, not the researcher's words. A number passes when the quote
// has it, or when it is the percent change between two numbers the quote has (to one decimal).
const CHECK_PROGRAM = [
  "const [file, url, quote, claim] = process.argv.slice(1);",
  "const fail = (why) => { console.error(why); process.exit(1); };",
  "const pages = JSON.parse(require('node:fs').readFileSync(file, 'utf8'));",
  "const page = pages.find((p) => p.url === url);",
  "if (!page) fail(`no page at ${url}`);",
  "if (!page.text.includes(quote)) fail(`the quote is not word for word in ${url}`);",
  "const numbers = (text) => (text.match(/\\d+(?:\\.\\d+)?/g) ?? []).map(Number);",
  "const quoted = numbers(quote);",
  "const change = (a, b) => Math.abs(Math.round(((b - a) / a) * 1000) / 10);",
  "const derived = (n) => quoted.some((a) => quoted.some((b) => a !== b && change(a, b) === n));",
  "for (const n of numbers(claim)) {",
  "  if (!quoted.includes(n) && !derived(n)) fail(`${n} is not in the quote`);",
  "}"
].join("\n");

export interface ClaimOutcome {
  readonly eventId: string;
  readonly facet: string;
  readonly claim: string;
  readonly decision: string;
  readonly why?: string;
}

export function createClaimDesk(harness: HarnessHandle, pagesFile: string) {
  const { os } = harness;
  const checked = new Set<string>();
  const failures = new Map<string, string[]>();

  // (1) The researcher's only way to record a finding. It starts unverified.
  const noteClaim = (facet: string) =>
    tool({
      name: "note_claim",
      description: "Record one finding. Quote the page word for word. Every number in the claim " +
        "must be in the quote, or be the percent change between two numbers in it.",
      inputSchema: { claim: "string", quote: "string", url: "string" },
      annotations: { risk: "low" },
      execute: ({ claim, quote, url }: { claim: string; quote: string; url: string }) => {
        const event = os.memory.append({
          kind: "claim",
          scope: SCOPE,
          producer: { id: `researcher-${facet}`, source: "tool" },
          content: { text: claim, data: { facet, quote, url } }
        });
        return { recorded: true, tier: os.memory.effectiveTier(event.id) ?? null };
      }
    });

  // (2) Check every claim not checked yet. A pass is promoted; a fail stays unverified, with why.
  async function checkNewClaims(): Promise<ClaimOutcome[]> {
    const contract = os.contracts.createGroundTruthContract({
      subjectKind: "memory",
      requiredTrustTier: "strong",
      allowedOracleKinds: ["execution"]
    });
    const outcomes: ClaimOutcome[] = [];
    const fresh = os.memory.list()
      .filter((event) => event.kind === "claim" && !checked.has(event.id))
      .sort((a, b) => byText(orderOf(a), orderOf(b))); // parallel members append in any order
    for (const event of fresh) {
      checked.add(event.id);
      const { facet, quote, url } = event.content?.data as Record<string, string>;
      const claim = event.content?.text ?? "";
      const command = [process.execPath, "-e", CHECK_PROGRAM, pagesFile, url!, quote!, claim];
      const receipt = await os.reality.verify({
        subject: { kind: "memory", id: event.id, metadata: { command } },
        contract
      });
      const decision = os.promotion.decide({
        subject: { kind: "memory", id: event.id },
        producer: { id: event.producer.id },
        receipts: [receipt],
        contract
      });
      if (decision.decision === "promote") {
        os.memory.append({
          kind: "promote",
          scope: event.scope,
          producer: { id: "claim-checker", source: "runtime" },
          targetEventId: event.id,
          promotionDecision: decision,
          groundTruthReceiptRef: receipt.id
        });
      }
      const outcome = { eventId: event.id, facet: facet!, claim, decision: decision.decision };
      if (receipt.status === "passed") {
        outcomes.push(outcome);
        continue;
      }
      const why = receiptReason(receipt.checks[0]?.summary); // (3) kept, and told to the member
      failures.set(facet!, [...(failures.get(facet!) ?? []), `"${claim}": ${why}`]);
      outcomes.push({ ...outcome, why });
    }
    return outcomes;
  }

  // (4) What the reviewer and the writer read: promoted claims only.
  function verifiedClaims() {
    return harness
      .defineMemoryView({ id: "verified-findings", scope: SCOPE })
      .entries()
      .map((entry) => {
        const { facet, quote, url } = entry.data as Record<string, string>;
        return { facet: facet!, claim: entry.text ?? "", quote: quote!, url: url! };
      })
      .sort((a, b) => byText(`${a.facet} ${a.claim}`, `${b.facet} ${b.claim}`));
  }

  const failuresOf = (facet: string) => failures.get(facet) ?? [];
  return { noteClaim, checkNewClaims, verifiedClaims, failures: failuresOf };
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Facet, then claim text: the order claims are checked and numbered in, whoever wrote first. */
function orderOf(event: { content?: { text?: string; data?: unknown } }): string {
  const facet = (event.content?.data as { facet?: string } | undefined)?.facet ?? "";
  return `${facet} ${event.content?.text ?? ""}`;
}

/** The check's own message, without the exit-code prefix the receipt adds. */
function receiptReason(summary: string | undefined): string {
  return (summary ?? "the check failed").replace(/^.*\(exited\):\s*/, "");
}

export type ClaimDesk = ReturnType<typeof createClaimDesk>;
export type VerifiedClaim = ReturnType<ClaimDesk["verifiedClaims"]>[number];
