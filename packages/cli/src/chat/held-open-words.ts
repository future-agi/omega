/** Core's words for a call that its provider only held open, from the beginning or after a part of the answer (model-answer-line.ts). */
export const isHeldOpen = (message: string): boolean =>
  message.includes("the provider only held the request open");

/** It had begun to answer before. */
export const hadBegun = (message: string): boolean => message.includes("got no more of its answer");
