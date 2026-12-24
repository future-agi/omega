/** After a failed sign-in with token sharing: the other ChatGPT sign-in. Empty for every other vendor. */
export function otherChatGptSignIn(vendor: string | undefined): string {
  return vendor === "openai-chatgpt"
    ? 'There is another ChatGPT sign-in: "ChatGPT (OpenAI)" in the list, or `omega login openai --oauth`.'
    : "";
}
