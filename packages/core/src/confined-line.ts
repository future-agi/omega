/**
 * confined-line.ts — whether a person can be asked about the command line being rated, and whether it runs in a kernel sandbox.
 * A variable that makes a known name start a file of the project (`PATH=./bin:$PATH git status`) is worth a question, not a
 * refusal: it counts only where someone can answer. In a kernel sandbox it gives nothing the project's own code does not have.
 */
let isConfined = false;
let isAsked = false;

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
