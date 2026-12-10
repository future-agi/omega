// Attempt tracing — one concern: a TraceSink that appends every runtime trace event as one JSONL line.
//
// The failure-pattern classifier reads these files: organ events (context.fresh_start,
// curiosity.observed, tool_forge.adopted, foraging.researched, adversarial_verify.*, tool.approval.*,
// context.rot.detected) are the authentic per-turn signals that attribute a failure to a component.
// Append-only + line-buffered so a crashed attempt still leaves its partial trace as evidence.

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { TraceEvent, TraceSink } from "@omega/core";

export class JsonlFileTraceSink implements TraceSink {
  private prepared = false;
  constructor(private readonly filePath: string) {}

  record(event: TraceEvent): void {
    if (!this.prepared) {
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
      this.prepared = true;
    }
    appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, { mode: 0o600 });
  }
}
