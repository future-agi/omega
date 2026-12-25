/**
 * forge-embedder-consent.ts — the embedder of a CLI tool forge's skill library, behind the same opt-in as memory recall.
 *
 * A `RuntimeToolForge` keeps a skill library of the tools it forged and restored, and embeds each tool's description
 * and each new gap ("<capability> <reason>") to find earlier tools like it for the code writer. With a model embedder
 * that text goes to a provider, which bills the account behind the key. A key alone is not consent:
 * GOOGLE_APPLICATION_CREDENTIALS and OPENAI_API_KEY are often set for other tools, and `omega code-worker` builds its
 * forge by default. So both CLI forges (`omega code-worker`, and `omega chat --forge-tools`) resolve their embedder
 * here, under the opt-in every other CLI embedder already has (`model-resolver.ts`, `semanticRecallEnabled`):
 *
 *  - WITHOUT `OMEGA_SEMANTIC_RECALL=1`: no embedder. The forge uses core's built-in character embedder
 *    (`createForgeEmbedder`), which ranks by spelling, sends nothing and says nothing.
 *  - `OMEGA_OFFLINE=1`: the same, silently, opt-in or not, as memory recall.
 *  - WITH it: the choice memory recall makes (`resolveDefaultEmbedder`: the first provider whose keys are set, or the
 *    one `OMEGA_EMBEDDER` names), which says once on stderr where text goes when it first sends some.
 *  - WITH it, but no provider usable (no key, a relative or unreadable key path, no project, a named provider missing
 *    a setting, one the managed settings refuse, or a builder that throws): the character embedder, and ONE line on
 *    the forge's stderr saying so
 *    ({@link FORGE_NO_EMBEDDER_LINE}, {@link forgeEmbedderFailedLine}), so the opt-in never silently does nothing.
 *
 * Nothing here sends anything: an embedder built here first sends text when the forge embeds a description or a gap.
 */
import type { BatchMemoryEmbedder } from "@omega/core";
import { resolveDefaultEmbedder, semanticRecallEnabled } from "./model-resolver.js";

/** The line a forge writes when `OMEGA_SEMANTIC_RECALL=1` is set and no embedding provider can be used. */
export const FORGE_NO_EMBEDDER_LINE =
  "omega: OMEGA_SEMANTIC_RECALL=1 is set, but no embedding provider's keys are set and usable, so the tool forge " +
  "finds earlier forged tools by spelling with its built-in character embedder and sends no text.\n";

/** The line a forge writes when `OMEGA_SEMANTIC_RECALL=1` is set and building the embedder threw `reason`. */
export function forgeEmbedderFailedLine(reason: string): string {
  return (
    `omega: OMEGA_SEMANTIC_RECALL=1 is set, but the tool forge could not build its embedder (${reason}), so it ` +
    "finds earlier forged tools by spelling with its built-in character embedder and sends no text.\n"
  );
}

export interface ForgeEmbedderInput {
  /**
   * Where the opt-in, `OMEGA_OFFLINE` and every provider's keys are read; only this object is read. Pass the object
   * the process's other embedders read (`process.env` in the CLI): their first-request line is said once per object.
   */
  readonly env: Record<string, string | undefined>;
  /** Where the line for an opt-in that cannot be honoured is written. */
  readonly stderr: { write(text: string): unknown };
}

/**
 * The embedder for a CLI forge's skill library, or `undefined` for core's built-in character embedder. Never throws:
 * an opt-in it cannot honour is reported on `stderr` (once per stream and line) and the forge keeps the character
 * embedder.
 */
export function resolveForgeEmbedder(input: ForgeEmbedderInput): BatchMemoryEmbedder | undefined {
  if (!semanticRecallEnabled(input.env)) return undefined;
  // OMEGA_OFFLINE=1 keeps every recall path off the network, opted in or not, and is not a failure to report.
  if (input.env.OMEGA_OFFLINE === "1") return undefined;
  let embedder: BatchMemoryEmbedder | undefined;
  let refused: string | undefined;
  try {
    embedder = resolveDefaultEmbedder({ env: input.env, onRefused: (why) => (refused = why) });
  } catch (error) {
    sayOnce(input.stderr, forgeEmbedderFailedLine(oneLine(error)));
    return undefined;
  }
  if (embedder === undefined)
    sayOnce(input.stderr, refused === undefined ? FORGE_NO_EMBEDDER_LINE : forgeEmbedderFailedLine(refused));
  return embedder;
}

/** An error's message on one line, bounded, for the failure line. */
function oneLine(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
  return message.length > 200 ? `${message.slice(0, 199)}…` : message.length > 0 ? message : "unknown error";
}

/** The lines already written to each stream, so several forges in one process say a line once. */
const spoken = new WeakMap<object, Set<string>>();

function sayOnce(stream: { write(text: string): unknown }, line: string): void {
  let lines = spoken.get(stream);
  if (lines === undefined) {
    lines = new Set();
    spoken.set(stream, lines);
  }
  if (lines.has(line)) return;
  lines.add(line);
  try {
    stream.write(line);
  } catch {
    // A closed stderr must never break the forge.
  }
}
