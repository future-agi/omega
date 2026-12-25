/** The line above an answer whose team left something open, as a script reads it. */
import type { ContentPart, RunOutput } from "@omega/core";
import { ownField } from "../own-fields.js";

/**
 * Core puts one short sentence for a person above such an answer and keeps the full finding in
 * `metadata.societyAnswerQualification.notice`. A script (`-p`, `--json`, a pipe) gets the full finding there, in the
 * words it has always had. An answer without the sentence comes back as it is.
 */
export function withFullAnswerNotice(output: RunOutput): RunOutput {
  const qualification = ownField(output.metadata ?? {}, "societyAnswerQualification");
  if (qualification === null || typeof qualification !== "object" || Array.isArray(qualification))
    return output;
  const sentence = ownField(qualification, "answerNotice");
  const full = ownField(qualification, "notice");
  if (typeof sentence !== "string" || typeof full !== "string") return output;
  const { content } = output;
  if (typeof content === "string")
    return content.startsWith(`${sentence}\n\n`)
      ? { ...output, content: `${full}${content.slice(sentence.length)}` }
      : output;
  const [first, ...rest] = content;
  if (first?.type !== "text" || first.text !== sentence) return output;
  const notice: ContentPart = { ...first, text: full };
  return { ...output, content: [notice, ...rest] };
}
