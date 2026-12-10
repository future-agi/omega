/**
 * The words every terminal surface uses for a run's spend figure.
 *
 * There are TWO numbers for one run and they are not the same number: the live meter — what the run
 * cost Omega at Omega's own internal rate — and the invoice, which settles later in the billing
 * ledger and is $0 on an included or bring-your-own-key plan. A terminal that prints the first with
 * no label, next to an `omega account usage` that reads $0.00, has told the customer their charge
 * disappeared. This module holds the one phrasing, so the run report, `/overview`, and the exit
 * epilogue cannot drift into three different claims about the same money.
 *
 * The console's CostMeter says "Task cost · live meter (internal rate) — the billed amount settles
 * in Billing"; these are the same two facts in the terminal's terser register, pointing at the
 * terminal's own ledger command instead of the Billing page.
 */

/** The command that holds the actual bill. */
export const BILL_LEDGER_COMMAND = "omega account usage";

/** What the figure IS — Omega's own meter, not a price the client computed and not the invoice. */
export const INTERNAL_RATE_LABEL = "Omega's internal-rate meter";

/** The terse in-line qualifier for surfaces with no room for the full sentence. */
export const INTERNAL_RATE_SUFFIX = "at internal rate";

/** Where the money actually settles, in one sentence, for surfaces that can afford one. */
export const BILL_SETTLES_SENTENCE =
  `Spend is ${INTERNAL_RATE_LABEL}, not the invoice — what you are billed settles in ` +
  `\`${BILL_LEDGER_COMMAND}\`, and on an included or bring-your-own-key plan that is $0.`;

/** The same pointer as a continuation row under a compact figure (no leading capital, no period). */
export const BILL_SETTLES_FRAGMENT =
  `internal rate is Omega's own meter, not the bill — that settles in \`${BILL_LEDGER_COMMAND}\``;
