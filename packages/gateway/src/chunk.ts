/**
 * Reply chunking — split a reply into platform-sized pieces WITHOUT cutting mid-line where avoidable:
 * greedily pack whole lines; hard-split any single line longer than the limit. Always returns ≥1 chunk.
 * A ceiling too small to fit a surrogate pair throws rather than corrupting the character.
 * Extracted so the registry and the streaming-delivery path share one implementation without a cycle.
 */
export function chunkMessage(text: string, max: number): string[] {
  const limit = Math.max(1, max);
  if (text.length <= limit) {
    return [text];
  }
  const chunks: string[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    if (line.length > limit) {
      if (current.length > 0) { chunks.push(current); current = ""; }
      for (let i = 0; i < line.length;) {
        const chunk = messagePrefix(line.slice(i), limit);
        if (chunk.length === 0) {
          throw new RangeError("A character cannot fit in a message. Set maxMessageLength to at least 2.");
        }
        chunks.push(chunk);
        i += chunk.length;
      }
      continue;
    }
    const candidate = current.length === 0 ? line : `${current}\n${line}`;
    if (candidate.length > limit) { chunks.push(current); current = line; }
    else { current = candidate; }
  }
  if (current.length > 0) { chunks.push(current); }
  return chunks.length > 0 ? chunks : [""];
}

/** Internal shared prefix: respect the UTF-16 ceiling without separating a surrogate pair. */
export function messagePrefix(text: string, max: number): string {
  let end = Math.min(text.length, Math.max(0, Math.trunc(max)));
  const before = text.charCodeAt(end - 1);
  const after = text.charCodeAt(end);
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
    end -= 1;
  }
  return text.slice(0, end);
}
