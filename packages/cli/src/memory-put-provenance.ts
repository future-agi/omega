/**
 * WRITE PROVENANCE FOR THE OPERATOR SURFACE.
 *
 * A `MemoryRecord` records WHAT was remembered, never where it came from. The runtime already fixes
 * that for its own writes: `createLocalUnifiedMind` wraps its store in
 * `createProvenanceStampingMemoryStore`, so every record the agent learns carries a
 * `metadata.provenance` header. `omega memory put` went straight to `FileMemoryStore` and skipped
 * that wrapper, so every record an operator taught the agent persisted unattributed and
 * `omega memory list --provenance` printed `provenance: (none)` for all of them — the governed
 * project-memory journey's acceptance ("records persist with scope/provenance") failed on the
 * provenance half while scope, the required-judgment refusal and search ranking all held
 * (GATE-RW-207 / QA-0160).
 *
 * This module is the missing half: it turns the flags an operator actually typed into the stamp
 * options for the write that is actually happening. It invents nothing.
 *   - `gateStatus` is `admitted` when the store's write gate screened the write (the default since
 *     L08-11), and `ungated` with `--no-write-gate`, which stores the content as given.
 *   - An unrecognised `--provenance-source` is REFUSED by name. The flag used to be absent
 *     entirely, so `--provenance-source qa` exited 0 and stored nothing — a quiet success that
 *     told the caller their attribution had been recorded when it had not.
 *   - There is no `writerAgentId`. `--agent-id` on `memory put` is the tenant the record BELONGS
 *     to (it binds an `agent`-scoped record, see memory-scope-binding.ts), not the agent that
 *     authored the write, and the record already carries it as its own field. Copying it into the
 *     header would claim an agent wrote what a human typed — the exact "who told it that?"
 *     confusion the provenance header exists to settle. Same for `--session-id`.
 */

import type { MemoryProvenanceStampOptions, MemoryWriteSource } from "@omega/core";

/** Every source the provenance header understands, in the order `MemoryWriteSource` declares them. */
export const MEMORY_WRITE_SOURCES = [
  "runtime",
  "learning",
  "tool",
  "conversation",
  "user",
  "unified-mind",
  "import",
  "society",
  "unknown"
] as const satisfies readonly MemoryWriteSource[];

/**
 * An operator typing `omega memory put` at a terminal IS the user teaching the agent, so that is the
 * honest default. A script writing on someone else's behalf says so with `--provenance-source`.
 */
const DEFAULT_MEMORY_PUT_SOURCE: MemoryWriteSource = "user";

/** Which surface minted the write. `source` alone cannot separate the CLI from the console or TUI. */
const DEFAULT_MEMORY_PUT_NOTE = "omega memory put";

/** The attribution a `memory put` invocation supplied, already lifted off argv by the caller. */
export interface MemoryPutProvenanceInput {
  /** `--provenance-source`. Absent means {@link DEFAULT_MEMORY_PUT_SOURCE}. */
  readonly source?: string | undefined;
  /** `--provenance-note`. Absent means {@link DEFAULT_MEMORY_PUT_NOTE}. */
  readonly note?: string | undefined;
  /** `--no-write-gate`: the store's write gate did not screen this write. */
  readonly ungated?: boolean;
}

/**
 * Validate `--provenance-source` against the closed set the header understands. A value outside it
 * cannot be stored as a source, and dropping it silently is what this repair exists to stop.
 */
export function memoryWriteSourceFromFlag(raw: string | undefined): MemoryWriteSource {
  if (raw === undefined) {
    return DEFAULT_MEMORY_PUT_SOURCE;
  }
  const match = MEMORY_WRITE_SOURCES.find((source) => source === raw);
  if (match === undefined) {
    throw new Error(
      `--provenance-source must be one of: ${MEMORY_WRITE_SOURCES.join(", ")} (got ${raw}). ` +
        "It names the subsystem that minted this write and is stored verbatim; Omega will not " +
        "record a source it cannot interpret."
    );
  }
  return match;
}

/**
 * Build the provenance header options for one `memory put`. Every field is either something the
 * caller stated or something the CLI knows to be true of this write (the surface, and whether the
 * store's write gate ran). Nothing else is asserted, because nothing else is known.
 */
export function memoryPutProvenance(input: MemoryPutProvenanceInput = {}): MemoryProvenanceStampOptions {
  return {
    source: memoryWriteSourceFromFlag(input.source),
    // The store's write gate screens every put unless `--no-write-gate` turned it off (L08-11).
    gateStatus: input.ungated === true ? "ungated" : "admitted",
    note: input.note ?? DEFAULT_MEMORY_PUT_NOTE
  };
}
