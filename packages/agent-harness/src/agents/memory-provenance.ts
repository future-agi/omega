import type { JsonObject } from "@omega/core";
import type { SessionMessage } from "./session-schema.js";

const FILE_READS = new Set(["file_read", "file_list", "workspace_search"]);
const LOCAL_TOOLS = new Set([...FILE_READS, "file_write", "workspace_edit", "omega_todo", "memory_recall", "memory_remember"]);
const token = (name: string) => name.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 64);

/** Provenance describes exposure, not trust: workspace files can contain untrusted text too.
 * Compatibility field names are retained: turnTools/contentSources/externalContentInTurn now
 * describe exposure in the run before this write, including restored context and recalled sources.
 */
export function memoryProvenance(turn = 0, tools: readonly string[] = [], inherited: readonly string[] = []): JsonObject {
  const sources = new Set(inherited.filter((source) => source === "workspace-file" || source === "external"));
  for (const name of tools) {
    if (FILE_READS.has(name)) sources.add("workspace-file");
    else if (!LOCAL_TOOLS.has(name)) sources.add("external");
  }
  return { turn, writingTool: "memory_remember", turnTools: [...new Set(tools.map(token).filter(Boolean))].slice(0, 8),
    contentSources: sources.size ? [...sources].sort() : ["none"], externalContentInTurn: sources.has("external") };
}

/** Run-scoped conservative exposure. Started tools count even before their results; no turn resets it. */
export class TurnMemoryProvenance {
  private readonly tools = new Set<string>();
  private readonly sources = new Set<string>();
  private write = memoryProvenance();
  started(name: string, turn: number): void {
    if (name === "memory_remember") this.write = memoryProvenance(turn, [...this.tools], [...this.sources]);
    this.tools.add(name);
  }
  /** Results can reach the model even without a physical start (for example a refused tool). */
  result(name: string): void { this.tools.add(name); }
  /** All recalled candidates count conservatively, even if optional recall later truncates or times out. */
  recalled(values: readonly unknown[]): void {
    for (const value of values) {
      if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
      const metadata = value as Record<string, unknown>;
      if (Object.hasOwn(metadata, "externalContentInTurn") && metadata.externalContentInTurn === true) this.sources.add("external");
      if (Object.hasOwn(metadata, "contentSources") && Array.isArray(metadata.contentSources)) {
        for (const source of metadata.contentSources) if (source === "external" || source === "workspace-file") this.sources.add(source);
      }
    }
  }
  /** Restored messages keep tool names and the rendered recall provenance; never infer a clean summary. */
  restore(messages: readonly SessionMessage[]): void {
    const names = new Map<string, string>();
    for (const message of messages) {
      if (message.role === "assistant") for (const call of message.toolCalls ?? []) names.set(call.id, call.name);
      if (message.role === "tool") this.result(message.name ?? names.get(message.toolCallId) ?? "unknown_tool");
      if (message.role === "user" && message.pinned) {
        // A persisted compaction can have discarded the original tools and recall annotations.
        this.sources.add("external"); this.sources.add("workspace-file");
      }
      const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
      // Automatic recall stores its source projection as text in the first user message. Explicit
      // memory_recall stores JSON in a tool message. Matching user-supplied lookalikes only over-taints.
      if (/external content in that turn|sources: [^\n)]*\bexternal\b|"externalContentInTurn"\s*:\s*true|"contentSources"\s*:\s*\[[^\]]*"external"/.test(text)) this.sources.add("external");
      if (/sources: [^\n)]*\bworkspace-file\b|"contentSources"\s*:\s*\[[^\]]*"workspace-file"/.test(text)) this.sources.add("workspace-file");
    }
  }
  snapshot(): JsonObject { return structuredClone(this.write); }
}
