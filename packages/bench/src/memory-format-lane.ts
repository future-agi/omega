/**
 * The FORMAT lane: does a fact expressed in a non-prose source survive ingestion, and can it be
 * recalled once it has?
 *
 * Two arms, one store implementation, one ranking law, one query. The ONLY difference between them
 * is the door the bytes came through:
 *
 *   - `file-text`  — `ingestMemoryDocument` with the raw bytes as `text`. This is the whole of what
 *                    the layer could do before the connector lane, and it is the BEFORE number.
 *   - `connector`  — `ingestMemorySource`, which resolves a connector, segments the source into rows
 *                    or sections, and never lets a chunk span two of them.
 *
 * Both arms are written into the SAME store class with the same options, under a workspace scope, and
 * queried through `store.search` — the same call the `recall` tool makes. There is no benchmark-only
 * index anywhere in this file: if the write path is broken, this lane reports a retrieval failure,
 * which is the correct outcome.
 *
 * A THIRD tenant's copy of the same corpus is written into every store, and the lane asserts that not
 * one of its records is ever returned. An ingestion lane that improved recall by widening the scope
 * predicate would look like a win on every metric here; the isolation assertion is what makes that
 * impossible to report as one.
 */

import {
  FORMAT_QUESTIONS,
  FORMAT_SOURCES,
  buildReport,
  formatChromeAt,
  formatRecallAt,
  formatSurvivalRate,
  scoreFormatQuestion,
  type BenchmarkReport,
  type FormatQuestionScore,
  type FormatStoredRecord,
  type ReportMetric
} from "@omega/core/harness-os-memory-eval";
import {
  InMemoryMemoryStore,
  ingestMemoryDocument,
  ingestMemorySource,
  type MemoryDocumentBinding
} from "@omega/core";

/** Which door the bytes came through. */
export type FormatArm = "file-text" | "connector";

const TENANT = "format-tenant-a";
const FOREIGN_TENANT = "format-tenant-b";

function binding(workspaceId: string): MemoryDocumentBinding {
  return { scope: "workspace", workspaceId };
}

/** Ingest every fixture through one arm, into one workspace. Refusals are collected, not thrown. */
async function ingestArm(
  store: InMemoryMemoryStore,
  arm: FormatArm,
  workspaceId: string,
  refusals: string[]
): Promise<void> {
  for (const source of FORMAT_SOURCES) {
    const id = `${workspaceId}:${source.id}`;
    if (arm === "connector") {
      await ingestMemorySource(
        {
          uri: source.uri,
          text: source.text,
          // A binary source carries authoritative bytes; a text source is encoded from its string.
          // Never the other way round: re-encoding a UTF-8 decoding of a PDF does not round-trip.
          bytes: source.bytes ?? new TextEncoder().encode(source.text),
          mediaType: source.mediaType,
          filename: source.filename
        },
        { id, binding: binding(workspaceId), actor: "memory-format-lane" },
        { store }
      );
      continue;
    }
    // The BEFORE arm, verbatim: the bytes are the document text and nothing parses them.
    try {
      await ingestMemoryDocument(
        {
          id,
          text: source.text,
          binding: binding(workspaceId),
          provenance: { sourceUri: source.uri, channel: "upload", actor: "memory-format-lane" }
        },
        { store }
      );
    } catch (error) {
      // A REFUSAL is a legitimate outcome for this arm and must be reported as one: the text door
      // rejecting a PDF is better behaviour than storing mojibake, and either way the fact does not
      // reach the store, which is what `survives` measures. Only this arm may refuse — a throw from
      // the connector arm is a real failure and is left to propagate.
      refusals.push(`${source.id}: text door refused the source — ${(error as Error).message.split("\n")[0]}`);
    }
  }
}

/** Every record one tenant holds, as the scorer sees it. */
async function storedFor(store: InMemoryMemoryStore, workspaceId: string): Promise<FormatStoredRecord[]> {
  const records = await store.list("workspace");
  return records
    .filter((record) => record.workspaceId === workspaceId)
    .map((record) => ({ id: record.id, text: record.content }));
}

export interface FormatArmOutcome {
  readonly arm: FormatArm;
  readonly scores: readonly FormatQuestionScore[];
  readonly recordCount: number;
  /** Foreign-tenant records that leaked into a result. MUST be 0. */
  readonly leaks: number;
  readonly notes: readonly string[];
}

/** Run one arm end to end. */
export async function runFormatArm(arm: FormatArm, cutoffs: readonly number[]): Promise<FormatArmOutcome> {
  const store = new InMemoryMemoryStore({ graph: true, lexical: true });
  const refusals: string[] = [];
  await ingestArm(store, arm, TENANT, refusals);
  // The other tenant's copy of the SAME corpus, in the SAME store. A leak is possible here, which is
  // the only honest way to assert it does not happen.
  await ingestArm(store, arm, FOREIGN_TENANT, refusals);

  const stored = await storedFor(store, TENANT);
  const foreignIds = new Set((await storedFor(store, FOREIGN_TENANT)).map((record) => record.id));
  const maxK = Math.max(...cutoffs);
  const scores: FormatQuestionScore[] = [];
  const notes: string[] = [...new Set(refusals)];
  let leaks = 0;

  for (const question of FORMAT_QUESTIONS) {
    const results = await store.search({
      text: question.text,
      scopes: ["workspace"],
      workspaceId: TENANT,
      retrieval: { mode: "hybrid" },
      limit: maxK
    });
    const ranked: FormatStoredRecord[] = [];
    for (const result of results) {
      if (foreignIds.has(result.record.id)) {
        leaks += 1;
        notes.push(`LEAK: ${question.id} returned ${FOREIGN_TENANT}'s record ${result.record.id}`);
        continue;
      }
      ranked.push({ id: result.record.id, text: result.record.content });
    }
    const score = scoreFormatQuestion(question, stored, ranked, cutoffs);
    scores.push(score);
    notes.push(
      `${question.id} [${arm}] survives=${score.survives} firstHitRank=${score.firstHitRank} ` +
        `chrome@10=${score.chromeAt.get(10) ?? 0}`
    );
  }
  return { arm, scores, recordCount: stored.length, leaks, notes };
}

function metricsFor(outcome: FormatArmOutcome, cutoffs: readonly number[]): ReportMetric[] {
  const metrics: ReportMetric[] = [
    {
      name: "survives (fact reached the store intact) — THE ingestion metric",
      value: formatSurvivalRate(outcome.scores),
      n: outcome.scores.length
    }
  ];
  for (const k of cutoffs) {
    metrics.push({ name: `recall@${k}`, value: formatRecallAt(outcome.scores, k), n: outcome.scores.length });
  }
  for (const k of cutoffs) {
    metrics.push({
      name: `[negative, lower is better] chrome records in top ${k}`,
      value: formatChromeAt(outcome.scores, k),
      n: outcome.scores.length
    });
  }
  metrics.push({ name: "records written for this tenant", value: outcome.recordCount, n: 1 });
  metrics.push({
    name: "[negative, MUST be 0] cross-tenant records returned",
    value: outcome.leaks,
    n: outcome.scores.length
  });
  return metrics;
}

/** Build one report per arm. Never blended: the two arms are two systems. */
export async function runFormatLane(cutoffs: readonly number[]): Promise<BenchmarkReport[]> {
  const reports: BenchmarkReport[] = [];
  for (const arm of ["file-text", "connector"] as const) {
    const startedAt = new Date().toISOString();
    const outcome = await runFormatArm(arm, cutoffs);
    reports.push(
      buildReport({
        benchmarkId: "omega-mem-format",
        split: `v1/${arm}`,
        source: "omega/packages/core/src/harness-os/memory-eval/dataset-formats.ts",
        granularity: "fact",
        systemUnderTest: `omega InMemoryMemoryStore mode=hybrid graph=on ingest=${arm}`,
        grader: {
          kind: "labelled-substitute",
          name: "omega format-ingestion span-containment scorer (deterministic, no model)",
          source: "omega/packages/core/src/harness-os/memory-eval/dataset-formats.ts:scoreFormatQuestion",
          deviations: [
            "Hand-built by this project; not comparable to any published benchmark.",
            "Scored by SPAN CONTAINMENT rather than chunk id, because the two arms produce different " +
              "chunks and an id label would not be comparable across them.",
            "`chrome@k` is a NEGATIVE metric: an EMPTY store scores a perfect 0 on it, so it must " +
              "never be read as a capability."
          ]
        },
        denominator: { scored: outcome.scores.length, available: FORMAT_QUESTIONS.length, exclusions: [] },
        metrics: metricsFor(outcome, cutoffs),
        startedAt,
        finishedAt: new Date().toISOString(),
        notes: outcome.notes
      })
    );
  }
  return reports;
}
