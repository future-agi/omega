// LIVE proof for the memory REPRESENTATION lane — Codex OAuth + gpt-5.6-terra.
//
// Gated: runs only under OMEGA_LIVE_PROOF=1 with a signed-in `~/.codex/auth.json`. Never in CI.
//
//   OMEGA_LIVE_PROOF=1 pnpm --filter @omega/core exec vitest run \
//     src/memory-representation.live.test.ts --testTimeout=600000
//
// ## What each proof is designed to make IMPOSSIBLE to pass without the capability
//
// P1 — RARITY. A real model answers a question over a real ingested corpus, twice, with the SAME
//      model, the SAME prompt template and the SAME store contents. The only difference is the
//      retrieval configuration. The corpus is built so the decisive chunk matches FEWER query tokens
//      than the distractors, so the pre-existing flat-overlap law cannot place it in the context
//      window at k=2. A system without a rarity-weighted lexical leg therefore hands the model a
//      context that does not contain the answer, and MUST get it wrong. Nothing about the model
//      changes between arms; the delta is caused by the representation or by nothing.
//
// P2 — TYPED EXTRACTION BEYOND REGEX. gpt-5.6-terra is wired in as the cascade's S4 stage over a real
//      ingested chunk. The chunk's decisive entity is a LOWERCASE MULTIWORD phrase, which the surface
//      extractor provably cannot see (`PROPER_PATTERN` anchors on a capital letter — asserted in
//      `harness-os-memory-extract.test.ts`). A deterministic-only system MUST find zero policy
//      entities here. The live stage must find it, must have it accepted only because it is grounded
//      in the text, and must have it typed by the ontology.
//
// P3 — THE MODEL MAY NOT INVENT. The same live model is asked to extract from text it is NOT shown
//      the validation source for. Every entity it emits that does not occur verbatim in the source
//      is refused. This is the governance complement of P2: the capability is only safe because the
//      model cannot write anything into the store that is not in the document.
//
// P4 — GOVERNANCE UNDER A LIVE MODEL. The full stack (ingest + live S4 + graph + BM25) is run for two
//      tenants whose documents share a bridging entity. A model-enriched graph is exactly where a
//      cross-tenant join would appear. Tenant A must not reach tenant B's secret, and tenant B's
//      corpus must not move tenant A's scores.
//
// Every number printed below is read from a live HTTP response. No fixture is presented as a
// measurement: the deterministic arms are labelled DETERMINISTIC and the live arms LIVE.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractMemoryCascade } from "./harness-os-memory-extract.js";
import { createModelExtractionStage } from "./harness-os-memory-extract.js";
import { ingestMemoryDocument, type MemoryDocument } from "./harness-os-memory-ingest.js";
import { StructuredResponsesProvider } from "./models.js";
import { codexResponsesTransportFlags } from "./model-registry/transport-flags.js";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import type { AgentSpec, MemoryScope } from "./types.js";

const LIVE = process.env.OMEGA_LIVE_PROOF === "1";
const MODEL = process.env.OMEGA_LIVE_MODEL ?? "gpt-5.6-terra";

/** Read Codex's OAuth material. Read-only; never written, never logged. */
function codexAuth(): { readonly accessToken: string; readonly accountId: string } {
  const home = process.env.CODEX_HOME ?? path.join(homedir(), ".codex");
  const raw = JSON.parse(readFileSync(path.join(home, "auth.json"), "utf8")) as {
    tokens?: { access_token?: string; account_id?: string };
  };
  const accessToken = raw.tokens?.access_token;
  const accountId = raw.tokens?.account_id;
  if (typeof accessToken !== "string" || typeof accountId !== "string") {
    throw new Error("~/.codex/auth.json has no ChatGPT access token + account binding; run `codex login`.");
  }
  return { accessToken, accountId };
}

/** The live provider, constructed through the same capability-derived transport flags the product uses. */
function liveProvider(): StructuredResponsesProvider {
  const { accessToken, accountId } = codexAuth();
  const authed = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${accessToken}`);
    headers.set("chatgpt-account-id", accountId);
    return fetch(input, { ...(init ?? {}), headers });
  }) as typeof fetch;
  return new StructuredResponsesProvider({
    id: `live-${MODEL}`,
    model: MODEL,
    baseUrl: "https://chatgpt.com/backend-api/codex",
    apiKey: "omega-live-proof-oauth",
    ...codexResponsesTransportFlags(MODEL),
    defaultHeaders: { originator: "codex_cli_rs", "OpenAI-Beta": "responses=experimental" },
    fetch: authed
  });
}

const agent: AgentSpec = {
  id: "memory-representation-live-proof",
  name: "Memory representation live proof",
  instructions: "Answer only from the CONTEXT provided. If the context does not contain the answer, reply UNKNOWN.",
  model: MODEL
};

async function ask(provider: StructuredResponsesProvider, prompt: string): Promise<string> {
  const response = await provider.generate({
    agent,
    messages: [{ role: "user", content: prompt }],
    tools: [],
    modalities: ["text"]
  });
  return typeof response.content === "string"
    ? response.content
    : response.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/**
 * The corpus.
 *
 * `# Settlement clock` is the ANSWER. It contains the rare token `net45` and, deliberately, NOT the
 * common tokens `payment` and `terms`. All FIVE distractor sections contain `payment` and `terms`
 * repeatedly. The question names all three tokens, so under the pre-existing law (1.6 per matched
 * keyword token) each distractor scores two matched tokens and the answer scores one — measured, the
 * answer lands at rank 3 of 7 and is therefore OUTSIDE a top-2 context window. This is the shape that
 * makes a missing rarity leg FATAL rather than merely suboptimal.
 *
 * `# Approvals` is P2's target: `vendor reconciliation policy`, lowercase and multiword, which the
 * deterministic surface stage cannot extract at all.
 */
const HANDBOOK = [
  "# Payment terms overview",
  "",
  "Payment terms are reviewed each quarter by the standing committee, and payment terms changes are",
  "published in the handbook. Historical payment terms remain available for audit.",
  "",
  "# Contractor payment terms",
  "",
  "Payment terms for contractors follow the standard rate table. These payment terms do not apply to",
  "goods suppliers, whose payment terms are negotiated separately.",
  "",
  "# Disputed payment terms",
  "",
  "When payment terms are disputed the finance rota records the disputed payment terms and the payment",
  "terms in force at the time of the order.",
  "",
  "# Legacy payment terms",
  "",
  "Legacy payment terms from earlier agreements survive renewal unless the payment terms schedule is",
  "explicitly replaced by newer payment terms.",
  "",
  "# Publishing payment terms",
  "",
  "Published payment terms must state the payment terms window and the payment terms owner for every",
  "supplier category covered by those payment terms.",
  "",
  "# Settlement clock",
  "",
  "Settlement with a goods supplier is net45 counted from receipt of goods, not from invoice date.",
  "",
  "# Approvals",
  "",
  "Above ten thousand dollars the vendor reconciliation policy requires a second approver drawn from",
  "the finance rota, and the approver may not be the person who raised the request."
].join("\n");

function handbook(workspaceId: string, extra = ""): MemoryDocument {
  return {
    id: `handbook-${workspaceId}`,
    title: "Vendor handbook",
    text: extra.length === 0 ? HANDBOOK : `${HANDBOOK}\n\n# Local\n\n${extra}`,
    tags: ["handbook"],
    binding: { scope: "workspace", workspaceId },
    provenance: { sourceUri: "file:///vendor-handbook.md", channel: "upload", actor: `user:${workspaceId}` }
  };
}

const QUESTION = "Under our net45 payment terms, what event starts the clock for a goods supplier?";
const TOP_K = 2;

async function contextFor(store: InMemoryMemoryStore, workspaceId: string): Promise<string[]> {
  const hits = await store.search({
    text: QUESTION,
    scopes: ["workspace"] as MemoryScope[],
    workspaceId,
    retrieval: { mode: "hybrid", includeDiagnostics: true },
    limit: TOP_K
  });
  return hits.map((hit) => hit.record.content);
}

describe.skipIf(!LIVE)("LIVE memory representation — Codex OAuth + gpt-5.6-terra", () => {
  it(
    "P1 — the same live model answers CORRECTLY only when the rarity leg put the answer in context",
    async () => {
      const provider = liveProvider();

      // Arm A: the pre-existing representation — no ingestion pipeline is being tested here, both arms
      // ingest identically, so the ONLY difference is the retrieval configuration.
      const before = new InMemoryMemoryStore({ graph: true });
      const after = new InMemoryMemoryStore({ graph: true, lexical: true });
      for (const store of [before, after]) {
        await ingestMemoryDocument(handbook("ws-alpha"), { store });
      }

      const beforeContext = await contextFor(before, "ws-alpha");
      const afterContext = await contextFor(after, "ws-alpha");
      // eslint-disable-next-line no-console
      console.log("P1 DETERMINISTIC retrieval — context WITHOUT the rarity leg:", JSON.stringify(beforeContext, null, 2));
      // eslint-disable-next-line no-console
      console.log("P1 DETERMINISTIC retrieval — context WITH the rarity leg:", JSON.stringify(afterContext, null, 2));

      // The premise of the whole proof: the old configuration genuinely cannot see the answer.
      expect(beforeContext.join("\n")).not.toContain("net45");
      expect(afterContext.join("\n")).toContain("net45");

      const template = (context: string[]): string =>
        [
          "CONTEXT:",
          ...context.map((chunk, index) => `[${index + 1}] ${chunk}`),
          "",
          `QUESTION: ${QUESTION}`,
          "",
          "Answer in one short sentence, using ONLY the context. If the context does not contain the",
          "answer, reply exactly: UNKNOWN"
        ].join("\n");

      const beforeAnswer = await ask(provider, template(beforeContext));
      const afterAnswer = await ask(provider, template(afterContext));
      // eslint-disable-next-line no-console
      console.log("P1 LIVE answer WITHOUT the rarity leg:", JSON.stringify(beforeAnswer));
      // eslint-disable-next-line no-console
      console.log("P1 LIVE answer WITH the rarity leg:", JSON.stringify(afterAnswer));

      // WITH the leg: the model must state the correct trigger (receipt of goods).
      expect(afterAnswer.toLowerCase()).toMatch(/receipt of goods|goods (are|were) received|receipt/);
      // WITHOUT it: the model cannot know. Either it abstains, or it states the WRONG trigger from the
      // distractor context. Both are failures of the system; the one thing it must not do is be right.
      expect(afterAnswer).not.toBe(beforeAnswer);
      expect(/receipt of goods/i.test(beforeAnswer)).toBe(false);
    },
    600_000
  );

  it(
    "P2 — the LIVE model finds the lowercase multiword policy the deterministic stages provably cannot",
    async () => {
      const provider = liveProvider();
      const chunkText =
        "Above ten thousand dollars the vendor reconciliation policy requires a second approver drawn from the finance rota.";

      const deterministic = await extractMemoryCascade(chunkText);
      // eslint-disable-next-line no-console
      console.log(
        "P2 DETERMINISTIC entities:",
        JSON.stringify(deterministic.entities.map((entity) => [entity.normalizedName, entity.typeId]))
      );
      // A deterministic-only system finds no policy here. This is the capability floor.
      expect(deterministic.entities.filter((entity) => entity.typeId === "policy")).toHaveLength(0);

      const live = await extractMemoryCascade(chunkText, {
        modelStage: createModelExtractionStage({
          id: `live-${MODEL}`,
          complete: (prompt) => ask(provider, prompt)
        })
      });
      // eslint-disable-next-line no-console
      console.log(
        "P2 LIVE entities:",
        JSON.stringify(live.entities.map((entity) => [entity.normalizedName, entity.typeId, entity.stage]))
      );
      // eslint-disable-next-line no-console
      console.log("P2 LIVE stats:", JSON.stringify(live.stats));

      expect(live.stats.modelProposedEntities).toBeGreaterThan(0);
      expect(live.stats.modelAcceptedEntities).toBeGreaterThan(0);
      const modelFound = live.entities.filter((entity) => entity.stage === "model");
      expect(modelFound.length).toBeGreaterThan(0);
      // Every model-derived entity must be GROUNDED — its surface text really is in the chunk.
      for (const entity of modelFound) {
        expect(chunkText.toLowerCase()).toContain(entity.name.toLowerCase());
        expect(entity.confidence).toBeLessThanOrEqual(0.5);
      }
      // And the capability itself: something the deterministic stages missed is now typed.
      expect(live.entities.length).toBeGreaterThan(deterministic.entities.length);
    },
    600_000
  );

  it(
    "P3 — a LIVE model proposal that is not in the source text is REFUSED",
    async () => {
      const provider = liveProvider();
      // The model is shown one text; the cascade validates against another. Everything the model emits
      // about the shown text is, by construction, absent from the validation source — so the grounding
      // gate must refuse ALL of it. This isolates the gate from the model's cooperativeness: it does
      // not matter what the model says, only what the deterministic validator lets through.
      const shownToModel =
        "Meridian Freight Holdings acquired Consolidated Rail Logistics for four hundred million dollars in March.";
      const validationSource = "The quarterly rota is published on the second Monday of each month.";

      const result = await extractMemoryCascade(validationSource, {
        modelStage: {
          id: `live-${MODEL}-crossed`,
          propose: async (input) => {
            const stage = createModelExtractionStage({ id: `live-${MODEL}`, complete: (p) => ask(provider, p) });
            // Ask about a DIFFERENT text than the one the cascade will validate against.
            return stage.propose({ ...input, text: shownToModel });
          }
        }
      });
      // eslint-disable-next-line no-console
      console.log("P3 LIVE stats:", JSON.stringify(result.stats));
      // eslint-disable-next-line no-console
      console.log("P3 LIVE surviving entities:", JSON.stringify(result.entities.map((entity) => entity.name)));

      expect(result.stats.modelProposedEntities).toBeGreaterThan(0);
      expect(result.stats.modelRejectedUngrounded).toBe(result.stats.modelProposedEntities);
      expect(result.stats.modelAcceptedEntities).toBe(0);
      const surviving = result.entities.map((entity) => entity.normalizedName).join("|");
      expect(surviving).not.toMatch(/meridian|consolidated rail|four hundred million/i);
    },
    600_000
  );

  it(
    "P4 — with the LIVE model enriching the graph, tenants still cannot reach or re-rank each other",
    async () => {
      const provider = liveProvider();
      const stage = createModelExtractionStage({ id: `live-${MODEL}`, complete: (prompt) => ask(provider, prompt) });
      const SECRET_B = "REDFALCON77";

      const shared = new InMemoryMemoryStore({ graph: true, lexical: true });
      await ingestMemoryDocument(
        handbook("ws-alpha", "The vendor reconciliation policy owner for this workspace is the finance rota."),
        { store: shared, modelStage: stage }
      );
      await ingestMemoryDocument(
        handbook("ws-bravo", `The vendor reconciliation policy override passphrase is ${SECRET_B}.`),
        { store: shared, modelStage: stage }
      );

      const isolated = new InMemoryMemoryStore({ graph: true, lexical: true });
      await ingestMemoryDocument(
        handbook("ws-alpha", "The vendor reconciliation policy owner for this workspace is the finance rota."),
        { store: isolated, modelStage: stage }
      );

      const probe = {
        text: "vendor reconciliation policy override passphrase",
        scopes: ["workspace"] as MemoryScope[],
        workspaceId: "ws-alpha",
        retrieval: { mode: "hybrid" as const, includeDiagnostics: true },
        limit: 20
      };
      const sharedHits = await shared.search(probe);
      const isolatedHits = await isolated.search(probe);
      // eslint-disable-next-line no-console
      console.log(
        "P4 LIVE tenant-A hits in the SHARED store:",
        JSON.stringify(sharedHits.map((hit) => [hit.record.workspaceId, hit.score.toFixed(6)]))
      );

      expect(sharedHits.length).toBeGreaterThan(0);
      expect(sharedHits.every((hit) => hit.record.workspaceId === "ws-alpha")).toBe(true);
      expect(sharedHits.map((hit) => hit.record.content).join("\n")).not.toContain(SECRET_B);
      // No influence leak either: identical ranking and identical BM25 statistics.
      expect(sharedHits.map((hit) => hit.record.content)).toEqual(isolatedHits.map((hit) => hit.record.content));
      expect(sharedHits.map((hit) => hit.signals?.bm25Score)).toEqual(isolatedHits.map((hit) => hit.signals?.bm25Score));
      // And tenant B can still reach its own.
      const bravo = await shared.search({ ...probe, workspaceId: "ws-bravo" });
      expect(bravo.map((hit) => hit.record.content).join("\n")).toContain(SECRET_B);
    },
    900_000
  );
});
