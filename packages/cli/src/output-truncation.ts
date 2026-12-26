import type { RunOutput } from "@omega/core";

/** Render core's outcome, never infer it from short text or provider raw data in a surface. */
export function outputTruncationNotice(output: Pick<RunOutput, "outputTruncation"> | undefined): string {
  const cut = output?.outputTruncation;
  if (cut === undefined) return "";
  if (cut.reason === "byte_limit") return `Output cut at ${cut.limitBytes} bytes (of ${cut.originalBytes})`;
  return cut.reason === "output_limit" ? "truncated: output limit" : "";
}

/** For final plain/TUI presentation. JSON keeps content and the structured outcome separate. */
export function withOutputTruncationNotice(text: string, output: Pick<RunOutput, "outputTruncation"> | undefined): string {
  const notice = outputTruncationNotice(output);
  return notice.length === 0 ? text : `${text}\n\n${notice}`;
}

/** The text without the notice that {@link withOutputTruncationNotice} put at its end, and that notice; undefined when there is none. */
export function splitOutputTruncationNotice(
  text: string,
): { readonly text: string; readonly notice: string } | undefined {
  const [end, notice] =
    /\n\n(truncated: output limit|Output cut at \d+ bytes \(of \d+\))$/u.exec(text) ?? [];
  return end === undefined || notice === undefined
    ? undefined
    : { text: text.slice(0, -end.length), notice };
}
