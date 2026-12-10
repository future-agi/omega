// The proof pack: a task's answer, its artifacts, its citations and its receipts in one sealed JSON
// file that anyone can verify offline. Any edit to any part breaks the seal.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bindCitations,
  buildProofPack,
  createArtifactFs,
  verifyProofPack,
  type CapturedSource
} from "@omega/core";

export async function main() {
  const store = createArtifactFs({ root: mkdtempSync(join(tmpdir(), "proof-pack-")) });
  const page = await store.put("<p>Bolt reported $30M revenue for 2025.</p>", { kind: "snapshot" });
  const sources: CapturedSource[] = [{
    id: "bolt-ir", sourceUrl: "https://bolt.example/ir", capturedAt: "2026-09-27T00:00:00Z",
    artifactHash: page.sha256!
  }];
  const claims = [{ id: "revenue", text: "Bolt made $30M in 2025.", citations: ["bolt-ir"] }];
  const binding = await bindCitations({ claims }, sources, store);

  const pack = buildProofPack({
    task: { id: "task-42", title: "Bolt revenue", category: "research" },
    answer: "Bolt made $30M in 2025 (source: bolt.example/ir).",
    spend: { costUsd: 0.004, tokens: 1830 },
    artifacts: [
      { name: "brief.md", mediaType: "text/markdown", content: Buffer.from("# Bolt\n") },
      { name: "crawl.tar", sha256: "a".repeat(64), bytes: 9_000_000 } // (1)
    ],
    citation: { binding, sources }, // (2)
    now: () => "2026-09-27T00:00:00.000Z"
  });
  console.log(`sealed: ${pack.integrity.hash.slice(0, 16)}…, ${pack.artifacts.length} artifacts`);
  const carried = pack.artifacts.map((a) => `${a.name}=${a.storage.embedded}`);
  console.log(`embedded: ${carried.join(", ")}`);

  const file = JSON.stringify(pack); // (3)
  console.log(`as received: ok=${verifyProofPack(JSON.parse(file)).ok}`);

  const editedAnswer = JSON.parse(file);
  editedAnswer.answer = "Bolt made $300M in 2025.";
  console.log(`edited answer: ${verifyProofPack(editedAnswer).violations.map((v) => v.code)}`);

  const editedArtifact = JSON.parse(file);
  editedArtifact.artifacts[0].storage.content = Buffer.from("# Acme\n").toString("base64");
  const codes = verifyProofPack(editedArtifact).violations.map((v) => v.code);
  console.log(`edited artifact: ${codes.join(", ")}`);
  return pack;
}

if (process.argv[1] === import.meta.filename) await main();
