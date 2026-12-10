/**
 * Cookbook 26: document Q&A (RAG). Ingest a company's handbook (Markdown), an office list (CSV) and an
 * intranet page (HTML) into one tenant's memory, then answer an employee's question from the chunks
 * the runtime recalls, with a citation that resolves back to the source document and section.
 *
 * Ingestion and search need no model. Keyless by default: a scripted model keeps the chunks recall ranked
 * highest, then quotes the rule it finds in its memory context and cites it. With OMEGA_LIVE_VERTEX=1 (and
 * OMEGA_VERTEX_CREDS) the question runs on Gemini through Vertex AI, capped at three model calls.
 *
 *     node examples/cookbook/26-document-qa-rag/index.mjs
 */
import { buildContextPack, InMemoryMemoryStore, ingestMemoryDocument, ingestMemorySource, renderContextPack, runAgent } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

export const HANDBOOK = `# Acme employee handbook

## Expenses

Expenses up to $500 need no approval. Expenses over $500 need director approval before you pay.

## Travel

Book all travel at least 14 days ahead through the travel desk. Economy class for flights under 6 hours.

## Remote work

You may work remotely up to three days a week. Tell your manager which days.
`;

export const OFFICES_CSV = "office,city,wifi_network\nHQ,Lisbon,acme-hq\nNorth,Oslo,acme-north\n";

export const PASSWORDS_HTML =
  "<html><head><title>IT help</title><script>trackVisit()</script></head><body>" +
  "<nav>Home | IT | HR</nav><h1>Password resets</h1>" +
  "<p>Reset your password at the IT portal. A reset takes effect within 10 minutes.</p></body></html>";

export const ACME = { scope: "org", orgId: "acme" };

// 1. Ingest. Every document names its tenant (binding) and where it came from (provenance); ingestion
//    refuses a document without either. The id is caller-stable: ingesting the same id again replaces
//    that document's chunks instead of adding a second copy.
export async function ingestKnowledgeBase(store, { handbook = HANDBOOK } = {}) {
  const handbookReceipt = await ingestMemoryDocument(
    {
      id: "handbook",
      title: "Employee handbook",
      text: handbook,
      binding: ACME,
      provenance: { sourceUri: "file://handbook.md", channel: "upload", actor: "hr-team" }
    },
    { store }
  );
  const officesReceipt = await ingestMemorySource(
    { uri: "file://offices.csv", text: OFFICES_CSV, filename: "offices.csv" },
    { id: "offices", binding: ACME, actor: "hr-team" },
    { store }
  );
  const pageReceipt = await ingestMemorySource(
    { uri: "https://intranet.acme.test/it/passwords.html", text: PASSWORDS_HTML },
    { id: "it-passwords", binding: ACME, actor: "intranet-sync" },
    { store }
  );
  return [handbookReceipt, officesReceipt, pageReceipt];
}

// 2. The Q&A agent recalls the tenant's org-scoped chunks and writes nothing back, so employees'
//    questions never end up in the knowledge base.
export function handbookQa(model) {
  return {
    id: "handbook-qa",
    name: "Handbook Q&A",
    instructions:
      "Answer the employee's question using only the memory context. Quote the rule you used, then cite it " +
      "with its [mem:...] tag from the memory context. If the memory context does not answer the question, say so.",
    model: model.id,
    memory: { enabled: true, scopes: ["org"], topK: 3 }
  };
}

export async function askHandbook({ store, model, question, orgId = "acme", userId = "employee-7" }) {
  return runAgent(handbookQa(model), question, { providers: [model], memory: store, run: { orgId, userId } });
}

// 3. The scripted model answers two kinds of call. When more chunks match the question than topK keeps,
//    the agent's recall first asks the model which to keep, naming the candidates m1, m2, ... in the
//    order recall ranked them. The scripted reply keeps the first three. The answer call then quotes the
//    expense rule it finds in its memory context and cites the chunk.
export const isSelection = (request) => request.agent.id === "omega-memory-selector";

export function memoryContext(request) {
  const system = request.messages.find((message) => message.role === "system")?.content ?? "";
  const at = system.indexOf("Memory context");
  return at === -1 ? "" : system.slice(at);
}

export function answerFromContext(request) {
  const rule = /\[(mem:[^\]]+)\][^\n]*?(Expenses over \$\d+ need [^.]+\.)/.exec(memoryContext(request));
  return rule ? `${rule[2]} [${rule[1]}]` : "The handbook I was given does not answer that.";
}

export function scriptedReply(request) {
  return isSelection(request) ? "[m1]\n[m2]\n[m3]" : answerFromContext(request);
}

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-handbook-qa", turns: [scriptedReply, scriptedReply] }, maxCalls: 3 });
}

// 4. Resolve each [mem:...] citation in the answer to the chunk the run recalled, and from there to
//    the document, the section and the character span it came from.
export function citedSources(result) {
  const cited = new Set([...String(result.content).matchAll(/\[mem:([^\]\s]+)\]/g)].map((match) => match[1]));
  return (result.memoriesRecalled ?? [])
    .filter((record) => cited.has(record.id))
    .map((record) => {
      const ingest = record.metadata.ingest;
      return {
        documentId: ingest.documentId,
        section: ingest.headingPath.at(-1),
        chunk: `${ingest.chunkIndex + 1}/${ingest.chunkTotal}`,
        chars: [ingest.charStart, ingest.charEnd],
        sourceUri: ingest.sourceUri
      };
    });
}

// 5. See the context before any model does: search the tenant's chunks and pack them the way recall
//    does, optionally under a token budget.
export async function previewContext(store, question, { orgId = "acme", topK = 3, tokenBudget } = {}) {
  const results = await store.search({ text: question, scopes: ["org"], orgId, limit: topK });
  return renderContextPack(buildContextPack(results, { query: question, ...(tokenBudget !== undefined ? { tokenBudget } : {}) }));
}

export const QUESTION = "Do I need approval for a $700 expense?";

if (isMain(import.meta.url)) {
  // BM25 is opt-in per store: rank by how rare the matched words are, not only how many match.
  const store = new InMemoryMemoryStore({ lexical: true });
  for (const receipt of await ingestKnowledgeBase(store)) {
    const connector = receipt.connectorId !== undefined ? ` via connector ${receipt.connectorId}` : "";
    console.log(`ingested ${receipt.documentId}: ${receipt.chunkCount} chunk(s), format ${receipt.format}${connector}`);
  }
  const result = await askHandbook({ store, model: createModel(), question: QUESTION });
  console.log(`Q: ${QUESTION}`);
  console.log(`A: ${result.content}`);
  for (const source of citedSources(result)) {
    console.log(`source: ${source.documentId} > ${source.section} (chunk ${source.chunk}, chars ${source.chars.join("-")}) ${source.sourceUri}`);
  }
}
