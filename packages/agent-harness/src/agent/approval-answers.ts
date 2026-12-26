import type { Message } from "@omega/core";

/**
 * The user messages that are a person's answer to the approval of one call (core's approval-follow-up.ts): they are no yes for
 * another call, and may be a reviewer's. Known by their metadata or, where a store kept only role and content, by the result
 * of that call right before them, which holds the same words.
 */
export function answersToApprovals(messages: readonly Message[]): ReadonlySet<Message> {
  const found = new Set<Message>();
  let answered: string[] = [];
  for (const message of messages) {
    if (message.role === "assistant") answered = [];
    else if (message.role === "tool") answered.push(...answeredWords(message));
    else if (message.role === "user") {
      const at = typeof message.content === "string" ? answered.indexOf(message.content) : -1;
      if (at >= 0 || message.metadata?.omegaApproval !== undefined) found.add(message);
      if (at >= 0) answered.splice(at, 1);
    }
  }
  return found;
}

/** The words in the result of a call that a person answered instead of letting it run; none for a tool's own result. */
export function answeredWords(message: Message): readonly string[] {
  if (typeof message.content !== "string" || !message.content.startsWith('{"approval":"responded"'))
    return [];
  try {
    const { response } = JSON.parse(message.content) as { readonly response?: unknown };
    return typeof response === "string" ? [response] : [];
  } catch {
    return [];
  }
}
