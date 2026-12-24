/** Most characters of one recalled memory an embodied recall block repeats into the next request. */
export const EMBODIED_RECALL_ENTRY_MAX_CHARS = 2_000;

/**
 * One recalled entry, cut to {@link EMBODIED_RECALL_ENTRY_MAX_CHARS}. A long earlier answer is still in the
 * conversation history; repeating it whole on every later turn only multiplies the request size.
 */
export function boundedRecallEntry(content: string): string {
  if (content.length <= EMBODIED_RECALL_ENTRY_MAX_CHARS) return content;
  return `${content.slice(0, EMBODIED_RECALL_ENTRY_MAX_CHARS)}… [${content.length - EMBODIED_RECALL_ENTRY_MAX_CHARS} more characters not shown]`;
}
