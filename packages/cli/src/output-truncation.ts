import type { RunOutput } from "@omega/core";

/** Render core's outcome, never infer it from short text or provider raw data in a surface. */
export function outputTruncationNotice(output: Pick<RunOutput, "outputTruncation"> | undefined): string {
  const cut = output?.outputTruncation;
  if (cut === undefined) return "";
  if (cut.reason === "byte_limit") return `Output cut at ${cut.limitBytes} bytes (of ${cut.originalBytes})`;
  return cut.reason === "output_limit" ? "truncated: output limit\nThis answer is not complete. For the rest, ask to go on from its last line, or ask for less at a time." : "";
}

/** For final plain/TUI presentation. JSON keeps content and the structured outcome separate. */
export function withOutputTruncationNotice(text: string, output: Pick<RunOutput, "outputTruncation"> | undefined): string {
  const notice = outputTruncationNotice(output);
  return notice.length === 0 ? text : `${text}\n\n${notice}`;
}
