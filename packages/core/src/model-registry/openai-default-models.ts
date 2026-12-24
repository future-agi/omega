/**
 * The OpenAI models used where nobody chose one. Change them here only. `standard` is the default of the OpenAI API
 * route (chat, sign-in and `--backend openai`); `small` is the default of the editor server (ACP), the code worker,
 * the Studio samples and the Future AGI gateway.
 *
 * A file that cannot import this package repeats the value; `openai-default-model.test.ts` in the CLI package holds
 * each copy to this one. A saved or named model is never replaced.
 */
export const OPENAI_DEFAULT_MODELS: { readonly standard: string; readonly small: string } =
  Object.freeze({
    standard: "gpt-6.2-sol",
    small: "gpt-6-luna",
  });

/**
 * The `small` model before the one above, or undefined from the day OpenAI ends it. A start goes on with it when OpenAI
 * refuses the newer one for the account. A server at an address of the person's own is asked for it on any day, since
 * OpenAI ends nothing there: such a caller passes `new Date(0)`.
 */
export function previousSmallOpenAiModel(now: Date = new Date()): string | undefined {
  return now.toISOString().slice(0, 10) < "2027-01-14" ? "gpt-4o-mini" : undefined;
}
