// The words for a turn that keeps no conversation (the API's stateless run), in plain words (STUDIO-10X §4; verdict
// S1-r10): one concern. Its switch says it (in the agent workspace's Run settings; in the conversations list of the
// screens that have no Run settings), and so does the line above Send while it is on.

/** The conversations list's switch. */
export const STATELESS_LABEL = "Send without a chat";
/** What the switch does, in a sentence (its title). */
export const STATELESS_TITLE = "Each turn stands alone: it joins no chat and starts none";
/** What the composer says while the switch is on. */
export const STATELESS_NOTE = "This turn is sent without a chat.";
