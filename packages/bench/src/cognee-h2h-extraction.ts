/**
 * HEAD-TO-HEAD lane: score COGNEE's extraction on OUR gold set, through OUR scorer.
 *
 * `--export` dumps the gold texts for the Python side. `--score` replays cognee's recorded output
 * through `scoreExtraction` — the identical function, gold set and folding law that produced our own
 * entity F1 0.8219 / relation F1 0.7619. Our arms are re-run here in the same process, so the two
 * numbers on the same page came out of the same code on the same day.
 *
 * ## The predicate-vocabulary problem, and how it is reported
 *
 * Our gold uses a CLOSED predicate set (`requires`, `owns`, `is_a`, `uses`, `part_of`, `causes`).
 * cognee's `relationship_name` is free text produced by the model — `depends_on`, `is_leased_to`,
 * `has_role`. Scoring cognee strictly on the exact triple therefore charges it for a vocabulary
 * mismatch that is a DESIGN difference, not a capability gap, and would produce a near-zero number
 * that tells a reader nothing.
 *
 * So relations are reported TWICE, and both are labelled:
 *
 *   - **strict**: exact `(subject, predicate, object)` on the folded names. This is the number our
 *     own extractor is scored on, unchanged. It is the right number for "can this system be dropped
 *     into a system that expects these predicates".
 *   - **predicate-agnostic**: the ordered `(subject, object)` pair, ignoring the predicate name. It
 *     answers "did the system find that these two things are related at all", which is the axis on
 *     which cognee can actually be compared. Our own extractor is scored on it too, so the
 *     comparison stays symmetric — a relaxation applied to one side only is not a measurement.
 *
 * Neither number is presented alone.
 */

import { hardenOmegaEntryPoint } from "@omega/core";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  EXTRACTION_GOLD_ID,
  EXTRACTION_GOLD_ITEMS,
  EXTRACTION_SYSTEMS,
  scoreExtraction,
  type ExtractionGoldItem,
  type ExtractionUnderTest
} from "@omega/core/harness-os-memory-eval";
import { normalizeEntityName } from "@omega/core/harness-os-memory-graph";
import type { MemoryGraphExtraction, MemoryRelationPredicate } from "@omega/core/harness-os-memory-graph";

interface CogneeExtractionItem {
  readonly id: string;
  readonly text: string;
  readonly path: string;
  readonly error: string | null;
  readonly entities: readonly { readonly name: string; readonly type?: string }[];
  readonly relations: readonly { readonly subject: string; readonly predicate: string; readonly object: string }[];
}

interface CogneeExtractionFile {
  readonly cogneeVersion: string;
  readonly path: string;
  readonly llmModel: string;
  readonly elapsedSec: number;
  readonly items: readonly CogneeExtractionItem[];
}

/**
 * Replay a recorded cognee extraction as an `ExtractionUnderTest`.
 *
 * cognee's names are folded with OUR `normalizeEntityName`, which is exactly what the scorer does to
 * our own extractor's output. Applying a different folding to each side is the quiet way to make a
 * comparison meaningless.
 */
export function cogneeReplayExtractor(file: CogneeExtractionFile): ExtractionUnderTest {
  const byText = new Map(file.items.map((item) => [item.text, item]));
  return (text: string): MemoryGraphExtraction => {
    const item = byText.get(text);
    if (item === undefined) {
      throw new Error(`no recorded cognee extraction for text: ${text.slice(0, 60)}`);
    }
    return {
      entities: item.entities.map((entity) => ({
        // cognee's own `type` is free text from the model, so there is no faithful mapping onto our
        // closed kind set. `noun_phrase` is the generic bucket; the scorer never reads `kind`.
        kind: "noun_phrase" as const,
        name: entity.name,
        normalizedName: normalizeEntityName(entity.name),
        // Real offset where cognee's name occurs, or -1 when the model returned a name that is not a
        // span of the text at all. The scorer does not read `at`; recording it truthfully rather than
        // defaulting to 0 keeps "cognee named something absent from the text" visible in the artifact.
        at: text.toLowerCase().indexOf(entity.name.toLowerCase())
      })),
      relations: item.relations.map((relation) => ({
        subject: relation.subject,
        // Free-text predicate carried through unchanged; the strict lane will mark it wrong unless it
        // happens to match, which is the honest outcome of a closed-vocabulary comparison.
        predicate: relation.predicate as MemoryRelationPredicate,
        object: relation.object
      }))
    };
  };
}

/** Predicate-agnostic relation PRF: did the system claim these two things are related at all. */
export async function scoreRelationPairs(
  extract: ExtractionUnderTest,
  items: readonly ExtractionGoldItem[]
): Promise<{ tp: number; fp: number; fn: number; precision: number; recall: number; f1: number }> {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  const pairKey = (subject: string, object: string): string =>
    `${normalizeEntityName(subject)}->${normalizeEntityName(object)}`;
  for (const item of items) {
    const extraction = await extract(item.text);
    const predicted = new Set(
      extraction.relations
        .filter((relation) => relation.predicate !== "co_occurs_with")
        .map((relation) => pairKey(relation.subject, relation.object))
    );
    const gold = new Set(item.relations.map((relation) => pairKey(relation.subject, relation.object)));
    for (const key of gold) {
      if (predicted.has(key)) {
        tp += 1;
      } else {
        fn += 1;
      }
    }
    for (const key of predicted) {
      if (!gold.has(key)) {
        fp += 1;
      }
    }
  }
  const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
  return { tp, fp, fn, precision, recall, f1: precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall) };
}

function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  if (argv.includes("--export")) {
    const out = flag(argv, "export") as string;
    await writeFile(
      out,
      JSON.stringify(EXTRACTION_GOLD_ITEMS.map((item) => ({ id: item.id, text: item.text })), null, 2),
      "utf8"
    );
    process.stdout.write(
      `exported ${EXTRACTION_GOLD_ITEMS.length} gold texts ` +
        `(${EXTRACTION_GOLD_ITEMS.reduce((n, i) => n + i.entities.length, 0)} gold entities, ` +
        `${EXTRACTION_GOLD_ITEMS.reduce((n, i) => n + i.relations.length, 0)} gold relations) to ${out}\n`
    );
    return;
  }

  const arms: { label: string; extract: ExtractionUnderTest }[] = [
    { label: EXTRACTION_SYSTEMS.surface.id, extract: EXTRACTION_SYSTEMS.surface.extract },
    { label: EXTRACTION_SYSTEMS.cascade.id, extract: EXTRACTION_SYSTEMS.cascade.extract }
  ];
  for (const file of argv.filter((value) => value.endsWith(".json"))) {
    const parsed = JSON.parse(await readFile(file, "utf8")) as CogneeExtractionFile;
    arms.push({
      label: `cognee ${parsed.cogneeVersion} ${parsed.path} (${parsed.llmModel})`,
      extract: cogneeReplayExtractor(parsed)
    });
  }

  const rows: string[] = [];
  rows.push(`# Extraction head-to-head — gold \`${EXTRACTION_GOLD_ID}\`, ${EXTRACTION_GOLD_ITEMS.length} texts`);
  rows.push("");
  rows.push(
    `Gold: ${EXTRACTION_GOLD_ITEMS.reduce((n, i) => n + i.entities.length, 0)} entities (CLOSED set), ` +
      `${EXTRACTION_GOLD_ITEMS.reduce((n, i) => n + i.relations.length, 0)} typed relations.`
  );
  rows.push("");
  rows.push("| system | entity P | entity R | entity F1 | rel F1 (strict triple) | rel F1 (predicate-agnostic pair) |");
  rows.push("|---|---:|---:|---:|---:|---:|");
  for (const arm of arms) {
    const report = await scoreExtraction(arm.extract, { extractorId: arm.label });
    const pairs = await scoreRelationPairs(arm.extract, EXTRACTION_GOLD_ITEMS);
    rows.push(
      `| ${arm.label} | ${report.entities.precision.toFixed(4)} | ${report.entities.recall.toFixed(4)} | ` +
        `${report.entities.f1.toFixed(4)} | ${report.relations.f1.toFixed(4)} | ${pairs.f1.toFixed(4)} |`
    );
    process.stderr.write(
      `${arm.label}: entities TP=${report.entities.truePositives} FP=${report.entities.falsePositives} ` +
        `FN=${report.entities.falseNegatives} | strict rel TP=${report.relations.truePositives} ` +
        `FP=${report.relations.falsePositives} FN=${report.relations.falseNegatives} | ` +
        `pair rel TP=${pairs.tp} FP=${pairs.fp} FN=${pairs.fn}\n`
    );
  }
  process.stdout.write(`${rows.join("\n")}\n`);
}

if (process.argv[1] !== undefined && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  // Freeze the built-in prototypes before reading argv (P-POLL ruling 51; OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, loudly).
  hardenOmegaEntryPoint({ entry: "cognee-h2h-extraction" });
  void main();
}
