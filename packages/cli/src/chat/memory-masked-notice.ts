import { maskedMemoryWrite, type JsonObject, type MemoryRecord, type RunOutput } from "@omega/core";

/**
 * The line `omega chat` prints after a turn whose memory writes were masked (lead ruling 193 (1); masking is never
 * silent). Chat writes the user's messages and its own replies to memory (`chatMemoryPolicy`), and the write gate
 * masks personal data in them by default, but nothing in the CLI read `RunOutput.memoriesMasked`, so a chat user was
 * never told. Line mode prints this line after the reply, and the TUI adds it to the transcript.
 *
 * The chat also writes to its store itself, outside the run: line mode's project note of each turn
 * (`checkpointCompletedTurn`) and a convention it learned, the TUI's accepted conversation memory, and the facts the
 * model stores with the chat's `remember` tool. The runtime does not see those writes, so {@link withMaskedMemoryWrites}
 * adds the masked ones to the turn's `memoriesMasked` before the line is printed.
 */

/** The name of the chat's own `remember` tool (`createChatMemoryTools`), whose result reports a masked write. */
const CHAT_REMEMBER_TOOL = "remember";

type MaskedMemoryWriteEntry = NonNullable<RunOutput["memoriesMasked"]>[number];

/**
 * One line naming how many of the turn's memory writes were masked and the kinds masked, in the order first found,
 * such as `memory: masked pii.email, pii.credit-card in 1 write`. Never a value or a preview of one. `undefined` when
 * nothing was masked, so a turn that masked nothing prints nothing.
 */
export function formatMemoryMaskedNotice(masked: RunOutput["memoriesMasked"]): string | undefined {
  if (masked === undefined || masked.length === 0) {
    return undefined;
  }
  const kinds: string[] = [];
  for (const entry of masked) {
    for (const kind of entry.kinds) {
      if (!kinds.includes(kind)) kinds.push(kind);
    }
  }
  return `memory: masked ${kinds.join(", ")} in ${masked.length} ${masked.length === 1 ? "write" : "writes"}`;
}

/**
 * What the chat's `remember` tool adds to its result for the record it stored: the record's `id`, and `masked` (the
 * fields and kinds masked, never the values, and the setting that keeps personal data) when the store masked it. The
 * model reads it and can tell the user; {@link withMaskedMemoryWrites} reads it back from the run's tool results.
 */
export function rememberToolMaskedFields(record: MemoryRecord): JsonObject {
  const masked = maskedMemoryWrite(record);
  return {
    id: record.id,
    ...(masked !== undefined ? { masked: { fields: [...masked.fields], kinds: [...masked.kinds], optIn: masked.optIn } } : {})
  };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** The masked writes the chat's `remember` tool reported in `toolResults` (see {@link rememberToolMaskedFields}). */
function rememberToolMaskedWrites(toolResults: RunOutput["toolResults"]): MaskedMemoryWriteEntry[] {
  return toolResults.flatMap((result) => {
    const content = result.name === CHAT_REMEMBER_TOOL ? result.content : undefined;
    if (content === null || typeof content !== "object" || Array.isArray(content)) return [];
    const { id, masked } = content as { id?: unknown; masked?: unknown };
    if (typeof id !== "string" || masked === null || typeof masked !== "object" || Array.isArray(masked)) return [];
    const { fields, kinds, optIn } = masked as { fields?: unknown; kinds?: unknown; optIn?: unknown };
    return isStringArray(fields) && isStringArray(kinds) && kinds.length > 0 && typeof optIn === "string"
      ? [{ memoryId: id, fields, kinds, optIn }]
      : [];
  });
}

/**
 * `output` with every masked write the chat made itself added to its `memoriesMasked`: the masked ones among `records`
 * (written by the host outside the run, such as the TUI's accepted conversation memory or line mode's project note),
 * and those the chat's `remember` tool reported in `output.toolResults`. A record already listed (by `memoryId`) is not
 * listed again, so calling this twice adds nothing. `output` itself when there is nothing to add.
 */
export function withMaskedMemoryWrites(output: RunOutput, records: readonly MemoryRecord[]): RunOutput {
  const listed = new Set((output.memoriesMasked ?? []).map((entry) => entry.memoryId));
  const fromRecords = records.flatMap((record) => {
    const masked = maskedMemoryWrite(record);
    return masked === undefined ? [] : [{ memoryId: record.id, ...masked }];
  });
  const added = [...rememberToolMaskedWrites(output.toolResults ?? []), ...fromRecords].filter((entry) => {
    if (listed.has(entry.memoryId)) return false;
    listed.add(entry.memoryId);
    return true;
  });
  return added.length === 0 ? output : { ...output, memoriesMasked: [...(output.memoriesMasked ?? []), ...added] };
}

/**
 * `output` with `records`, written by the host after the run (the TUI's accepted conversation memory), added to its
 * `memoriesWritten`, and the masked ones among them to its `memoriesMasked` ({@link withMaskedMemoryWrites}).
 */
export function withHostMemoryWrites(output: RunOutput, records: readonly MemoryRecord[]): RunOutput {
  return withMaskedMemoryWrites({ ...output, memoriesWritten: [...output.memoriesWritten, ...records] }, records);
}

/** The `memoriesMasked` of two runs merged into one output (a turn and its continuation), first then second. */
export function concatMemoriesMasked(first: RunOutput, second: RunOutput): Pick<RunOutput, "memoriesMasked"> {
  const memoriesMasked = [...(first.memoriesMasked ?? []), ...(second.memoriesMasked ?? [])];
  return memoriesMasked.length > 0 ? { memoriesMasked } : {};
}
