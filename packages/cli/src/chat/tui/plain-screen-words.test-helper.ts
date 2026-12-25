/**
 * Words that may not stand in the default view of the chat, one row per kind of reader they are meant for. A text for the
 * person that needs one of them is written in other words; `/verbose` and the receipts keep the technical text.
 */
const NOT_FOR_THE_PERSON: readonly (readonly [string, RegExp])[] = [
  [
    "names of tools, reasons and settings",
    /\b[a-z]+(?:_[a-z]+)+\b|\b(?:waitMs|maxSteps|route|cause|status|next|st)=/u,
  ],
  ["codes and notes for support", /\[TUI-|Diagnosis:|Details withheld|\bState: /u],
  [
    "notes for the model",
    /do not claim|before claiming|completion claims|Fix the arguments|local-executor|finalization|the operator|must not be attempted|Do not try|heredoc/iu,
  ],
  [
    "the planner's own words",
    /three-lane|\blanes?\b|\borgani?s?m?s?\b|task[- ]tree|direct path|node result|posture|\bbg y\b|slow path|fast path|repair round/iu,
  ],
  [
    "the code's own words",
    /composer draft|in-flight|uncommitted|best match|provisional|how this ran/iu,
  ],
];

/** The words of the table that `text` holds. */
export function wordsNotForThePerson(text: string): readonly string[] {
  return NOT_FOR_THE_PERSON.flatMap(([, word]) => word.exec(text)?.[0] ?? []);
}
