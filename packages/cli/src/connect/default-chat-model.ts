/**
 * Which of the models a custom provider's server lists chat starts on when the person has not named one: the first
 * that is not plainly something else than a chat model. A name that only hints at it stays a chat model, so the first
 * listed one is the default wherever it can chat.
 */

/** Words of a model id (split at anything but letters and digits) that name an embedding, ranking, speech, image or video model. */
const NOT_CHAT_WORD =
  /^(?:embed|embedding|embeddings|embedder|rerank|reranker|moderation|tts|whisper|transcribe|dall|dalle|imagen|sdxl|flux|sora|veo)\d*$/;

/** Whether the id plainly says that the model does not chat (`tts-1`, `text-embedding-3-small`, `dall-e-3`, `gpt-image-1`). */
export function plainlyNotChatModel(id: string): boolean {
  const lower = id.toLowerCase();
  return (
    /(?:^|\/)(?:gpt-image|stable-diffusion)\b/.test(lower) ||
    lower.split(/[^a-z0-9]+/).some((word) => NOT_CHAT_WORD.test(word))
  );
}

/** The model to start on among the ids a server lists: the first chat model, else the first listed. */
export function defaultListedModel(ids: readonly string[]): string | undefined {
  return ids.find((id) => !plainlyNotChatModel(id)) ?? ids[0];
}
