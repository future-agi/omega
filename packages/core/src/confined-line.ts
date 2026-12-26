/**
 * confined-line.ts — whether a person can be asked about the command line being rated, whether it runs in a kernel sandbox, and
 * whether it is one program of a line that was judged whole.
 * A variable that makes a known name start a file of the project (`PATH=./bin:$PATH git status`) is worth a question, not a
 * refusal: it counts only for a caller that says so. In a kernel sandbox it gives nothing the project's own code does not have.
 */
let isConfined = false;
let isAsked = false;
let isUnattended = false;
let isPartOfWrittenOut = false;
let isProgramOfLine = false;

/** Whether a variable that decides what a name starts raises the risk of the line being rated now. Internal. */
export function ratesStartedNames(): boolean {
  return (isAsked || isUnattended) && !isConfined;
}

/**
 * Whether a line that puts a folder in front of `PATH` for all that follows is rated higher whatever it starts then.
 * `isWrittenOut`: whether the line shows what it starts, so that the rule for started names has judged it. Internal.
 */
export function ratesPathSettings(isWrittenOut: () => boolean): boolean {
  return !isConfined && (isAsked || (isUnattended && !isPartOfWrittenOut && !isWrittenOut()));
}

/**
 * Rates the parts of a line one by one, each without the quotes and the settings around it. What the whole line shows, its parts
 * show: `isWrittenOut` is asked about the line, once. Internal.
 */
export function ratePartsOfLine(isWrittenOut: () => boolean, rate: () => void): void {
  const before = isPartOfWrittenOut;
  isPartOfWrittenOut = ratesStartedNames() && !isAsked && isWrittenOut();
  try {
    rate();
  } finally {
    isPartOfWrittenOut = before;
  }
}

/**
 * Rates a command line as one that runs in a kernel sandbox: `rateConfinedLine(() => classifyHardenedCommandRisk({ command }))`.
 * A variable that decides what a name starts (`PATH`, `HOME`) does not raise its risk there. `rate` must be synchronous.
 */
export function rateConfinedLine<T>(rate: () => T): T {
  const before = isConfined;
  isConfined = true;
  try {
    return rate();
  } finally {
    isConfined = before;
  }
}

/**
 * Rates a command line as one a person can be asked about: `rateAskedLine(() => classifyHardenedCommandRisk({ command }))`. Only
 * then does a variable that decides what a name starts (`PATH`, `HOME`) raise its risk. `rate` must be synchronous.
 */
export function rateAskedLine<T>(rate: () => T): T {
  const before = isAsked;
  isAsked = true;
  try {
    return rate();
  } finally {
    isAsked = before;
  }
}

/**
 * Rates a command line that nobody can be asked about: `rateUnattendedLine(() => classifyHardenedCommandRisk({ command }))`. It
 * is rated like {@link rateAskedLine}, with one exception: a line that sets `PATH` first and writes out the setting and every
 * program, as `export PATH=./x:$PATH && git status` does, is rated like `PATH=./x:$PATH git status`. `rate` must be synchronous.
 */
export function rateUnattendedLine<T>(rate: () => T): T {
  const before = isUnattended;
  isUnattended = true;
  try {
    return rate();
  } finally {
    isUnattended = before;
  }
}

/** Whether the text being rated is the words of one program of a line that was judged whole, redirects included. Internal. */
export function ratesProgramOfLine(): boolean {
  return isProgramOfLine;
}

/**
 * Rates the words of one program of a line (`isProgram`), joined with spaces, or the line itself. The quotes are gone from
 * such words, so a `>` in them (`grep "=>" a.ts`) is a character: the line's redirects were judged with the whole line.
 * `rate` must be synchronous.
 */
export function rateProgramOfLine<T>(isProgram: boolean, rate: () => T): T {
  const before = isProgramOfLine;
  isProgramOfLine = isProgram;
  try {
    return rate();
  } finally {
    isProgramOfLine = before;
  }
}
