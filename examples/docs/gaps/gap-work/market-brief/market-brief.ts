// The market brief: a research agent written as a Markdown file researches five companies with
// wide research, every claim is bound to a source page captured into a content-addressed store,
// and the bound claims become a doc and a sheet deliverable whose share verifies offline.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OMEGA_ARTIFACT_ATTESTATION_GENESIS,
  bindCitations,
  buildArtifactShareAttestation,
  buildArtifactShareReceipt,
  compileAgentDefinition,
  createArtifactFs,
  createDeliverableRegistry,
  createDeliverableStore,
  createManagedAgentSpec,
  createModelWideResearchWorker,
  createProviderFromModel,
  docGenerator,
  parseAgentDefinition,
  runWideResearch,
  sheetGenerator,
  verifyArtifactShareReceipt,
  type CapturedSource,
  type ReportClaim
} from "@omega/core";

export const COMPANIES = ["Acme", "Bolt", "Cobalt", "Delta", "Ember"];

/** Reads a source page. The default fetches it; the test passes recorded pages instead. */
export type Capture = (url: string) => Promise<string>;
const fetchPage: Capture = async (url) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.text();
};

interface Finding {
  readonly company: string;
  readonly revenueMusd: number;
  readonly source: string;
}

export async function main(capture: Capture = fetchPage) {
  // (1) The agent is a Markdown file. Compiling it gives a validated managed spec.
  const file = new URL("./agents/market-analyst.md", import.meta.url);
  const definition = parseAgentDefinition(readFileSync(file, "utf8"), { source: "file" });
  const input = compileAgentDefinition(definition, { accountId: "research" });
  const spec = createManagedAgentSpec(input);
  const budget = spec.budget?.perTask?.maxCostUsd;
  console.log(`agent: ${spec.id}, tools ${spec.allowedTools.join(" + ")}, ` +
    `risky actions ${spec.approvalPolicy.riskyActions}, budget $${budget}`);

  // (2) Wide research: one model call per company, the file's body as the duty.
  const model = process.env.OMEGA_LIVE_MODEL ?? definition.model ?? "openai:gpt-4o-mini";
  const worker = createModelWideResearchWorker({
    provider: createProviderFromModel(model),
    agent: { id: definition.name, name: definition.name, instructions: "", model },
    instruction: definition.instructions
  });
  const sweep = await runWideResearch({ items: COMPANIES, worker, concurrency: 2 });
  const failed = sweep.results.filter((r) => !r.ok).map((r) => r.item);
  console.log(`research: ${sweep.total} companies, ${sweep.succeeded} answered, failed: ${failed}`);
  const findings: Finding[] = sweep.results.flatMap((r) => (r.ok ? [JSON.parse(r.output!)] : []));

  // (3) Capture each source page into a content-addressed store; a page that fails stays out.
  const store = createArtifactFs({ root: mkdtempSync(join(tmpdir(), "market-brief-")) });
  const sources: CapturedSource[] = [];
  for (const finding of findings) {
    try {
      const page = await capture(finding.source);
      const ref = await store.put(page, { kind: "snapshot", mediaType: "text/html" });
      sources.push({
        id: finding.company,
        sourceUrl: finding.source,
        capturedAt: "2026-09-27T00:00:00.000Z",
        artifactHash: ref.sha256!
      });
    } catch (error) {
      console.log(`capture failed: ${(error as Error).message}`);
    }
  }

  // (4) Bind every claim to a captured source. A claim with no archived source is refused.
  const claims: ReportClaim[] = findings.map((f) => ({
    id: f.company,
    text: `${f.company} reported $${f.revenueMusd}M revenue in 2025.`,
    citations: [f.company]
  }));
  const binding = await bindCitations({ claims }, sources, store);
  const bound = findings.filter((f) => binding.bindings.some(
    (b) => b.claimId === f.company && b.resolvedSourceIds.length > 0));
  const refused = binding.refusals.map((r) => `${r.claimId} (${r.code})`);
  console.log(`citations: ${bound.length} bound, refused: ${refused.join(", ")}`);

  // (5) The bound claims become a doc and a sheet. Each id is the hash of its content.
  const registry = createDeliverableRegistry();
  registry.register(docGenerator);
  registry.register(sheetGenerator);
  const deliverables = createDeliverableStore({
    artifactFs: store,
    registry,
    gemini: createProviderFromModel(model),
    now: () => "2026-09-27T00:00:00.000Z"
  });
  const rows = bound.map((f) => [f.company, f.revenueMusd, f.source]);
  const sheet = await deliverables.create({ kind: "sheet", spec: {
    version: "omega-sheet-spec/v1",
    title: "2025 revenue by company",
    sheets: [{
      name: "Revenue",
      columns: [
        { header: "Company", type: "text" },
        { header: "Revenue", type: "currency", unit: "$", decimals: 0 },
        { header: "Source", type: "text" }
      ],
      rows: [...rows, ["Total", `=SUM(B2:B${rows.length + 1})`, ""]]
    }]
  } });
  const items = bound.map((f) => ({ text: `${f.company}: $${f.revenueMusd}M (${f.source})` }));
  const doc = await deliverables.create({ kind: "doc", spec: {
    version: "omega-doc-spec/v1",
    title: "Market brief: 2025 revenue",
    blocks: [
      { kind: "heading", level: 1, text: "What we found" },
      { kind: "list", items },
      { kind: "callout", tone: "warn", title: "Left out", text: [...failed, ...refused].join("; ") }
    ]
  } });
  const exported = await deliverables.export(sheet.id, "csv");
  const csv = new TextDecoder().decode(exported.bytes);
  const csvRows = csv.trim().split("\n").length - 1;
  console.log(`sheet: ${sheet.id.slice(0, 19)}… ${csvRows} rows as CSV`);
  console.log(`doc:   ${doc.id.slice(0, 19)}… "${doc.title}"`);

  // (6) Share the doc. Anyone who holds the id checks the receipt offline: no store, no network.
  const sharedAt = "2026-09-27T00:00:00.000Z";
  const attestation = buildArtifactShareAttestation({
    shareId: "share-1", artifactId: doc.id, kind: "doc", title: doc.title, sharedAt,
    expiresAt: "2026-10-27T00:00:00.000Z",
    sequence: 0,
    previousHash: OMEGA_ARTIFACT_ATTESTATION_GENESIS
  });
  const artifact = { id: doc.id, kind: doc.kind, title: doc.title, spec: doc.spec };
  const expiresAt = attestation.expiresAt;
  const receipt = buildArtifactShareReceipt({ artifact, attestation, sharedAt, expiresAt });
  const received = JSON.parse(JSON.stringify(receipt));
  console.log(`share: ok=${verifyArtifactShareReceipt(received).ok}`);
  received.artifact.spec.blocks[1].items[0].text = "Acme: $120M";
  const check = verifyArtifactShareReceipt(received);
  console.log(`edited copy: ok=${check.ok}, ${check.violations.map((v) => v.code).join(", ")}`);
  return { spec, sweep, binding, sheet, doc, receipt, check };
}

if (process.argv[1] === import.meta.filename) await main();
