/**
 * Detect a narrow response-scope loss: the user asks for a complete decoded/transcribed/
 * translated utterance, the response states that utterance, then its required FINAL ANSWER line
 * keeps only a contained fragment. This is deliberately response-grounded; it never guesses a
 * transformation or consults benchmark/reference knowledge.
 */

export interface ResponseScopeFidelityGate {
  readonly mismatch: boolean;
  readonly transformedUtterance?: string;
  readonly terminalAnswer?: string;
}

const COMPLETE_TRANSFORMATION_REQUEST_RE =
  /\b(?:decode|decrypt|decipher|transcribe|translate)\b[\s\S]{0,180}\b(?:message|text|passage|sentence|statement|recording|audio|speech|utterance)\b|\b(?:message|text|passage|sentence|statement|recording|audio|speech|utterance)\b[\s\S]{0,180}\b(?:decode|decrypt|decipher|transcribe|translate)\b/iu;

const ENCODED_WHAT_IT_SAYS_RE =
  /\b(?:encrypted|encoded|cipher(?:text)?)\b[\s\S]{0,300}\bwhat\s+(?:it|the\s+(?:message|text))\s+says\b/iu;

const TRANSFORM_RESULT_CUE_RE =
  /\b(?:gives?|reads?|says?|plaintext|decod(?:e|es|ed|ing)|decrypt(?:s|ed|ing|ion)?|decipher(?:s|ed|ing)?|translat(?:e|es|ed|ing|ion)|transcrib(?:e|es|ed|ing)|transcription)\b[^\n]{0,100}:\s*$/iu;

const APPLYING_TRANSFORM_CUE_RE =
  /\bapplying\b[^\n]{0,100}\b(?:cipher|shift|decod(?:e|ing)|decrypt(?:ion|ing)?|decipher(?:ing)?|translat(?:e|ion|ing)|transcri(?:be|bing|ption))\b[^\n]{0,50}:\s*$/iu;
const USING_TRANSFORM_RESULT_CUE_RE =
  /\busing\b[^\n]{0,80}\b(?:cipher|shift|decod(?:e|ing)|decrypt(?:ion|ing)?|decipher(?:ing)?|translat(?:e|ion|ing)|transcri(?:be|bing|ption))\b[^\n]{0,80}\b(?:to\s+(?:decode|decrypt|decipher|translate|transcribe)|gives?|yields?|produces?)\b[^\n]{0,50}:\s*$/iu;

const QUOTED_UTTERANCE_RE = /["“]([^"“”\n]{3,600})["”]/gu;
const TERMINAL_ANSWER_RE = /^[^\S\n\r\u2028\u2029]*FINAL\s+ANSWER\s*:\s*(.*)$/gimu;

function normalizedWords(value: string): readonly string[] {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
}

function completeTransformationRequested(taskText: string): boolean {
  const task = String(taskText ?? "");
  return COMPLETE_TRANSFORMATION_REQUEST_RE.test(task) || ENCODED_WHAT_IT_SAYS_RE.test(task);
}

function lastTerminalAnswer(responseText: string): { readonly index: number; readonly answer: string } | undefined {
  let selected: { readonly index: number; readonly answer: string } | undefined;
  for (const match of String(responseText ?? "").matchAll(TERMINAL_ANSWER_RE)) {
    selected = { index: match.index ?? 0, answer: (match[1] ?? "").trim() };
  }
  return selected;
}

function transformedUtterances(preamble: string): readonly string[] {
  const candidates: string[] = [];
  for (const match of preamble.matchAll(QUOTED_UTTERANCE_RE)) {
    const utterance = (match[1] ?? "").trim();
    const cueStart = Math.max(0, (match.index ?? 0) - 160);
    const cue = preamble.slice(cueStart, match.index ?? 0);
    const explicitOperation = APPLYING_TRANSFORM_CUE_RE.test(cue)
      || USING_TRANSFORM_RESULT_CUE_RE.test(cue);
    if (TRANSFORM_RESULT_CUE_RE.test(cue) || explicitOperation) candidates.push(utterance);
  }
  return candidates;
}

export function responseScopeFidelityGate(
  taskText: string,
  responseText: string,
): ResponseScopeFidelityGate {
  if (!completeTransformationRequested(taskText)) return { mismatch: false };
  const terminal = lastTerminalAnswer(responseText);
  if (terminal === undefined || terminal.answer.length === 0) return { mismatch: false };
  const answerWords = normalizedWords(terminal.answer);
  if (answerWords.length === 0) return { mismatch: false };
  const answer = answerWords.join(" ");
  const normalizedTask = normalizedWords(taskText).join(" ");
  const candidates = transformedUtterances(responseText.slice(0, terminal.index));
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const transformedUtterance = candidates[index]!;
    const utteranceWords = normalizedWords(transformedUtterance);
    if (utteranceWords.length < answerWords.length + 2 || utteranceWords.length < 4) continue;
    const utterance = utteranceWords.join(" ");
    if (normalizedTask.includes(utterance)) continue;
    if (!utterance.includes(answer)) continue;
    return {
      mismatch: true,
      transformedUtterance,
      terminalAnswer: terminal.answer,
    };
  }
  return { mismatch: false };
}

export function responseScopeFidelityRevisionInstruction(): string {
  return [
    "[response scope audit] Do NOT call tools and do NOT browse.",
    "The original request asks for the complete decoded, decrypted, deciphered, transcribed, or translated utterance.",
    "The current response states a longer transformed utterance before its terminal answer, but the terminal answer narrows that utterance to a contained fragment.",
    "Using only the original task and current response, return one complete replacement response in the exact required format.",
    "If the longer statement is the actual transformed output, preserve the entire utterance in the terminal answer; do not reduce it to an entity unless the original request explicitly asks for that entity.",
  ].join("\n");
}

export function responseScopeFidelityGateReceipt(): string {
  return "Response scope audit: checking that a complete transformed utterance was not narrowed in the terminal answer.";
}
