// What a caller whose list refuses sending (a viewer) can do where an empty conversation would invite a message: Chat's empty
// transcript and the story's empty new conversation say this instead of "Say something to …" (caller-may.ts decides the refusal).

/** The empty conversation's line for a caller who may not send: what he can read, never an invite to write. */
export const readerLine = (agent: string): string => `You can read the conversations with ${agent} and their runs.`;
