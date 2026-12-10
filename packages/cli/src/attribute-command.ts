import { readFile } from "node:fs/promises";
import {
  attributeRun,
  extractMemoryReadsFromTrace,
  extractSkillAdapterUsesFromTrace,
  extractRouteDecisionsFromTrace,
  proposeRollback,
  OMEGA_CAUSAL_ATTRIBUTION_PROTOCOL,
  type AttributeRunInput,
  type OmegaCausalAttribution,
  type MemoryRecord,
  type TraceEvent,
} from "@omega/core";

/**
 * `omega attribute --trace <run-output.json> [--rollback <causeId>] [--json]`
 *
 * Loads a RunOutput JSON, runs `attributeRun`, and prints ranked causal
 * candidates (memory-block / skill-adapter / route). With `--rollback <causeId>`,
 * also runs `proposeRollback` and prints the single reversible rollback op.
 *
 * Accepted input shapes:
 *   1. An `OmegaCausalAttribution` artifact — re-uses candidates directly.
 *   2. An `AttributeRunInput`-compatible object (must have `output.id`, `output.traceId`).
 *   3. The `RunOutput` returned by `runtime.run()` at the root (`id`, `traceId`). The trace
 *      extractors are applied to a `traceEvents` array when present.
 *
 * No CLI command writes any of these shapes: the file is written from SDK code (for example
 * `JSON.stringify({ ...output, traceEvents: sink.events })`). A bare trace-event array (the
 * `--trace-out` file of `omega eval` / `omega simulate`) and `omega run` output are rejected
 * with exit 2.
 *
 * Exit codes:
 *   0 — attribution printed (and rollback proposal when requested)
 *   1 — candidate not found for requested `--rollback <causeId>`
 *   2 — usage error (missing flag, unreadable file, bad JSON, unrecognisable shape)
 */

export interface AttributeCommandIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly stderr?: Pick<NodeJS.WriteStream, "write">;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

const HELP = [
  "omega attribute --trace <run-output.json> [--rollback <causeId>] [--json]",
  "",
  "  Loads a RunOutput JSON, ranks causal candidates (memory-block,",
  "  skill-adapter, route-decision), and prints the ranked causes with scores",
  "  and rollback refs.",
  "",
  "  --trace <file>     Path to the input JSON (required). Accepted shapes:",
  "                       - the RunOutput returned by runtime.run() in the SDK",
  "                         ({ id, traceId, ... } at the root, or wrapped as { output: { id, traceId } }),",
  "                         optionally with a traceEvents array (the run's TraceEvents, for example",
  "                         InMemoryTraceSink.events) and/or explicit memoryReads, skillAdapterUses",
  "                         and routeDecisions arrays;",
  "                       - an OmegaCausalAttribution this command printed with --json.",
  "                     No CLI command writes this file: write it from SDK code, for example",
  "                     JSON.stringify({ ...output, traceEvents: sink.events }). A bare trace-event",
  "                     array (eval/simulate --trace-out) and the omega run output are not accepted.",
  "  --rollback <id>    Also produce a reversible rollback proposal for the",
  "                     given candidate id. The proposal is never auto-applied.",
  "  --json             Print structured JSON instead of human-readable text.",
  "",
  "Examples:",
  "  omega attribute --trace run-output.json",
  "  omega attribute --trace run-output.json --rollback ca-memory_block-abcd1234 --json",
].join("\n");

// ---------------------------------------------------------------------------
// Input normalisation
// ---------------------------------------------------------------------------

/**
 * Determine if the loaded JSON is already an `OmegaCausalAttribution` artifact.
 */
function isCausalAttributionJson(value: unknown): value is OmegaCausalAttribution {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    v["protocol"] === OMEGA_CAUSAL_ATTRIBUTION_PROTOCOL &&
    typeof v["runId"] === "string" &&
    typeof v["traceId"] === "string" &&
    Array.isArray(v["candidates"]) &&
    typeof v["fingerprint"] === "string"
  );
}

/**
 * Coerce raw JSON into an `AttributeRunInput`.
 *
 * Accepts:
 *  - objects with a top-level `output` key that has `id` + `traceId`
 *  - objects that ARE the RunOutput directly (have `id` + `traceId` at root)
 *
 * Returns null when the shape is unrecognisable.
 */
function coerceToAttributeRunInput(value: unknown): AttributeRunInput | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;

  // Shape 1: { output: { id, traceId, ... }, memoryReads?, ... }
  if (
    typeof obj["output"] === "object" &&
    obj["output"] !== null &&
    typeof (obj["output"] as Record<string, unknown>)["id"] === "string" &&
    typeof (obj["output"] as Record<string, unknown>)["traceId"] === "string"
  ) {
    return value as AttributeRunInput;
  }

  // Shape 2: the RunOutput itself — wrap it
  if (typeof obj["id"] === "string" && typeof obj["traceId"] === "string") {
    const runOutput = obj as {
      id: string;
      traceId: string;
      agentId?: unknown;
      content?: unknown;
      messages?: unknown;
      toolResults?: unknown;
      learningItems?: unknown;
      memoriesWritten?: unknown;
      memoriesRecalled?: unknown;
    };

    // Build a minimal AttributeRunInput from the raw output.
    // Apply trace extractors when traceEvents is present.
    const traceEventsRaw: readonly TraceEvent[] = Array.isArray(obj["traceEvents"]) ? (obj["traceEvents"] as TraceEvent[]) : [];

    const extractedMemoryReads = extractMemoryReadsFromTrace(traceEventsRaw);
    const extractedSkillAdapterUses = extractSkillAdapterUsesFromTrace(traceEventsRaw);
    const extractedRouteDecisions = extractRouteDecisionsFromTrace(traceEventsRaw);

    // Merge explicit top-level arrays with extracted ones (explicit wins over extracted for de-dup).
    const memoryReads = Array.isArray(obj["memoryReads"])
      ? (obj["memoryReads"] as AttributeRunInput["memoryReads"])
      : extractedMemoryReads.length > 0 ? extractedMemoryReads : undefined;

    const skillAdapterUses = Array.isArray(obj["skillAdapterUses"])
      ? (obj["skillAdapterUses"] as AttributeRunInput["skillAdapterUses"])
      : extractedSkillAdapterUses.length > 0 ? extractedSkillAdapterUses : undefined;

    const routeDecisions = Array.isArray(obj["routeDecisions"])
      ? (obj["routeDecisions"] as AttributeRunInput["routeDecisions"])
      : extractedRouteDecisions.length > 0 ? extractedRouteDecisions : undefined;

    type RunOutputCore = AttributeRunInput["output"];

    // Build the output — exactOptionalPropertyTypes requires we never assign undefined to optional props.
    const outputId: string = runOutput.id;
    const outputAgentId: string = (runOutput.agentId as string | undefined) ?? "unknown";
    const outputSessionId: string = (obj["sessionId"] as string | undefined) ?? "unknown";
    const outputContent: string = (runOutput.content as string | undefined) ?? "";
    const outputMessages = Array.isArray(runOutput.messages) ? (runOutput.messages as RunOutputCore["messages"]) : ([] as RunOutputCore["messages"]);
    const outputToolResults = Array.isArray(runOutput.toolResults) ? (runOutput.toolResults as RunOutputCore["toolResults"]) : ([] as RunOutputCore["toolResults"]);
    const outputLearningItems = Array.isArray(runOutput.learningItems) ? (runOutput.learningItems as RunOutputCore["learningItems"]) : ([] as RunOutputCore["learningItems"]);
    const outputMemoriesWritten = Array.isArray(runOutput.memoriesWritten) ? (runOutput.memoriesWritten as RunOutputCore["memoriesWritten"]) : ([] as RunOutputCore["memoriesWritten"]);
    const outputTraceId: string = runOutput.traceId;

    // Build the output object. exactOptionalPropertyTypes requires that optional props are either
    // present with a non-undefined value OR absent entirely — we must not spread {key: undefined}.
    // We use Object.assign on a base object so we can conditionally add memoriesRecalled.
    const outputWithoutOptional: Pick<RunOutputCore, "id" | "agentId" | "sessionId" | "content" | "messages" | "toolResults" | "learningItems" | "memoriesWritten" | "traceId"> = {
      id: outputId,
      agentId: outputAgentId,
      sessionId: outputSessionId,
      content: outputContent,
      messages: outputMessages,
      toolResults: outputToolResults,
      learningItems: outputLearningItems,
      memoriesWritten: outputMemoriesWritten,
      traceId: outputTraceId,
    };

    const output: RunOutputCore = Array.isArray(runOutput.memoriesRecalled)
      ? Object.assign(outputWithoutOptional, { memoriesRecalled: runOutput.memoriesRecalled as MemoryRecord[] })
      : outputWithoutOptional;

    // Build the input — avoid assigning undefined to exactOptionalPropertyTypes fields.
    let input: AttributeRunInput;
    const baseInput = {
      output,
      attributedAt: new Date().toISOString(),
    };

    // Conditionally include optional arrays — exactOptionalPropertyTypes forbids assigning undefined.
    const withTraceEvents = traceEventsRaw.length > 0;

    if (memoryReads !== undefined && skillAdapterUses !== undefined && routeDecisions !== undefined) {
      if (withTraceEvents) {
        input = { ...baseInput, memoryReads, skillAdapterUses, routeDecisions, traceEvents: traceEventsRaw };
      } else {
        input = { ...baseInput, memoryReads, skillAdapterUses, routeDecisions };
      }
    } else if (memoryReads !== undefined && skillAdapterUses !== undefined) {
      if (withTraceEvents) {
        input = { ...baseInput, memoryReads, skillAdapterUses, traceEvents: traceEventsRaw };
      } else {
        input = { ...baseInput, memoryReads, skillAdapterUses };
      }
    } else if (memoryReads !== undefined && routeDecisions !== undefined) {
      if (withTraceEvents) {
        input = { ...baseInput, memoryReads, routeDecisions, traceEvents: traceEventsRaw };
      } else {
        input = { ...baseInput, memoryReads, routeDecisions };
      }
    } else if (skillAdapterUses !== undefined && routeDecisions !== undefined) {
      if (withTraceEvents) {
        input = { ...baseInput, skillAdapterUses, routeDecisions, traceEvents: traceEventsRaw };
      } else {
        input = { ...baseInput, skillAdapterUses, routeDecisions };
      }
    } else if (memoryReads !== undefined) {
      if (withTraceEvents) {
        input = { ...baseInput, memoryReads, traceEvents: traceEventsRaw };
      } else {
        input = { ...baseInput, memoryReads };
      }
    } else if (skillAdapterUses !== undefined) {
      if (withTraceEvents) {
        input = { ...baseInput, skillAdapterUses, traceEvents: traceEventsRaw };
      } else {
        input = { ...baseInput, skillAdapterUses };
      }
    } else if (routeDecisions !== undefined) {
      if (withTraceEvents) {
        input = { ...baseInput, routeDecisions, traceEvents: traceEventsRaw };
      } else {
        input = { ...baseInput, routeDecisions };
      }
    } else if (withTraceEvents) {
      input = { ...baseInput, traceEvents: traceEventsRaw };
    } else {
      input = baseInput;
    }

    return input;
  }

  return null;
}

// ---------------------------------------------------------------------------
// Text rendering helpers
// ---------------------------------------------------------------------------

function renderAttributionText(attribution: OmegaCausalAttribution): string {
  const lines: string[] = [
    `attribution  run=${attribution.runId}  trace=${attribution.traceId}`,
    `fingerprint  ${attribution.fingerprint}`,
    `summary      ${attribution.summary}`,
    `candidates   ${attribution.candidates.length}`,
    "",
  ];

  for (let i = 0; i < attribution.candidates.length; i++) {
    const c = attribution.candidates[i]!;
    lines.push(
      `  [${i + 1}] id=${c.id}  kind=${c.kind}  score=${c.score.toFixed(4)}`,
      `      artifact=${c.artifactId}`,
      `      label=${c.label}`,
      `      rollback.opKind=${c.rollbackRef.opKind}  rollback.targetId=${c.rollbackRef.targetId}` +
        (c.rollbackRef.secondaryRef !== undefined ? `  rollback.secondaryRef=${c.rollbackRef.secondaryRef}` : ""),
      `      evidence=[${c.evidenceEventIds.join(", ")}]`,
      ""
    );
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Main command
// ---------------------------------------------------------------------------

export async function attributeCommand(
  args: readonly string[],
  io: AttributeCommandIo = {}
): Promise<number> {
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;

  // Help
  if (args[0] === "help" || args[0] === "--help" || args[0] === "-h") {
    out.write(HELP + "\n");
    return 0;
  }

  // Required: --trace <file>
  const tracePath = valueAfter(args, "--trace");
  if (tracePath === undefined) {
    err.write("attribute: --trace <file> is required\nUsage: " + HELP + "\n");
    return 2;
  }

  const rollbackCauseId = valueAfter(args, "--rollback");
  const jsonMode = hasFlag(args, "--json");

  // --- Load file ---
  let raw: string;
  try {
    raw = await readFile(tracePath, "utf8");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    err.write(`attribute: cannot read file '${maskEchoedSpan(tracePath)}': ${maskCaughtErrorText(e, msg)}\n`);
    return 2;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    err.write(`attribute: '${maskEchoedSpan(tracePath)}' is not valid JSON\n`);
    return 2;
  }

  // --- Determine attribution ---
  let attribution: OmegaCausalAttribution;

  if (isCausalAttributionJson(parsed)) {
    // Already a completed attribution artifact — use directly.
    attribution = parsed;
  } else {
    // Coerce into an AttributeRunInput and compute attribution.
    const input = coerceToAttributeRunInput(parsed);
    if (input === null) {
      err.write(
        `attribute: '${maskEchoedSpan(tracePath)}' does not look like a run output or attribution artifact.\n` +
          `  Expected: an object with { output: { id, traceId } } or { id, traceId } at root,\n` +
          `  or an existing OmegaCausalAttribution (protocol="${OMEGA_CAUSAL_ATTRIBUTION_PROTOCOL}").\n`
      );
      return 2;
    }
    attribution = attributeRun(input);
  }

  // --- Emit attribution ---
  if (jsonMode) {
    out.write(JSON.stringify(attribution) + "\n");
  } else {
    out.write(renderAttributionText(attribution));
  }

  // --- Optional rollback proposal ---
  if (rollbackCauseId !== undefined) {
    let proposal;
    try {
      proposal = proposeRollback({ attribution, targetCandidateId: rollbackCauseId });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      err.write(`attribute: rollback proposal failed — ${maskCaughtErrorText(e, msg)}\n`);
      return 1;
    }

    if (jsonMode) {
      out.write(JSON.stringify(proposal) + "\n");
    } else {
      const op = proposal.op;
      out.write(
        [
          `rollback-proposal  candidateId=${proposal.candidateId}  applied=${String(proposal.applied)}  irreversible=${String(proposal.irreversible)}`,
          `  op.kind=${op.kind}`,
          "reason" in op ? `  op.reason=${op.reason}` : "",
          `  rationale=${proposal.rationale}`,
          `  fingerprint=${proposal.fingerprint}`,
          "",
        ]
          .filter((l) => l !== "")
          .join("\n") + "\n"
      );
    }
  }

  return 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedSpan } from "./environment-variable-name.js";
