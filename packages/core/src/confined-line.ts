/**
 * confined-line.ts — whether a person can be asked about the command line being rated, and whether it runs in a kernel sandbox.
 * A variable that makes a known name start a file of the project (`PATH=./bin:$PATH git status`) is worth a question, not a
 * refusal: it counts only for a caller that says so. In a kernel sandbox it gives nothing the project's own code does not have.
 */
let isConfined = false;
let isAsked = false;
let isUnattended = false;

/** Whether a variable that decides what a name starts raises the risk of the line being rated now. Internal. */
export function ratesStartedNames(): boolean {
  return (isAsked || isUnattended) && !isConfined;
}

/** Whether a line that puts a folder in front of `PATH` for all that follows is rated higher whatever it starts then. Internal. */
export function ratesPathSettings(): boolean {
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

/**
 * Rates a command line that nobody can be asked about: `rateUnattendedLine(() => classifyHardenedCommandRisk({ command }))`. A
 * variable raises its risk only if a program of the line then starts or loads something the line does not show, and
 * `export PATH=./x:$PATH && git status` is rated like `PATH=./x:$PATH git status`. {@link rateAskedLine} also asks about the
 * setting itself, whatever the line starts. `rate` must be synchronous.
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
