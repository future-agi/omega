// Which models a run's reasoning effort is sent to when nobody chose it for them (run-effort.ts): one concern, pure. The page
// offers the choice by the same rule (studio-ui run-options/run-options.ts, where it is explained); a test keeps both alike.

const TAKES_EFFORT =
  /^(?:openai:(?!(?:chat)?gpt-(?:3|4)|gpt-5-chat)|anthropic:claude-(?:(?:opus|sonnet)-4[-.][6-9]|[a-z]+-[5-9])(?!\d)|(?:google|gemini):gemini-(?!3-pro|.*-(?:image|tts|audio))(?:2\.5|[3-9])(?!\d))/;

/** Whether this model takes a reasoning effort of low, medium or high. */
export const takesReasoningEffort = (model: string): boolean => TAKES_EFFORT.test(model);
