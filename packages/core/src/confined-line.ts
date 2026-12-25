/**
 * confined-line.ts — whether a person can be asked about the command line being rated, whether it runs in a kernel sandbox, and
 * whether it is one program of a line that was judged whole.
 * A variable that makes a known name start a file of the project (`PATH=./bin:$PATH git status`) is worth a question, not a
 * refusal: it counts only where someone can answer. In a kernel sandbox it gives nothing the project's own code does not have.
 */
let isConfined = false;
let isAsked = false;
let isProgramOfLine = false;
let byRulesAlone = false;

/** Whether a variable that decides what a name starts raises the risk of the line being rated now. Internal. */
export function ratesStartedNames(): boolean {
  return isAsked && !isConfined;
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

/** Whether only the deny and require-approval rules of a policy are asked, and no risk is rated. Internal. */
export function judgesByRulesAlone(): boolean {
  return byRulesAlone;
}

/**
 * Judges a text by the deny and require-approval rules alone: all that holds a program of a line whose risk was rated as a whole.
 * Its risk is given as low, and no allow rule is read. `judge` must be synchronous.
 */
export function judgeByRulesAlone<T>(judge: () => T): T {
  const before = byRulesAlone;
  byRulesAlone = true;
  try {
    return judge();
  } finally {
    byRulesAlone = before;
  }
}

let isCommand = false;

/** Whether the line being rated is a command of a sandbox, quoted into one line. Internal. */
export function ratesCommand(): boolean {
  return isCommand;
}

/**
 * {@link rateAskedLine} for a command of a sandbox, quoted into one line. The script of `bash -c '<script>'` is rated as it is written;
 * its words stand there a second time without their quotes, and those say nothing more about it. Internal.
 */
export function rateAskedCommand<T>(rate: () => T): T {
  const before = isCommand;
  isCommand = true;
  try {
    return rateAskedLine(rate);
  } finally {
    isCommand = before;
  }
}
