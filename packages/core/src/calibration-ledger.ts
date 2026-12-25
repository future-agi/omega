// CALIBRATION LEDGER — one durable record per task comparing what the loop CONCLUDED against what an executed
// check actually PROVED.
//
// THE LEARNING (proven TB-2 bridge): the dangerous failure is the CONFIDENT-WRONG one — the agent self-reports
// "done" while no decisive (executed/behavioral) check ever confirmed it. To calibrate the loop over time you
// must record, per task, both the SELF verdict (`selfVerified`) and the DECISIVE evidence (`strongVerified`),
// then count how often the two disagree. This module builds that record as a pure value; the caller owns the
// append (file/db) so it stays testable. `miscalibrated` is the seed metric: a self-verified task with no
// decisive confirmation is exactly the calibration gap to drive down.

export const OMEGA_CALIBRATION_LEDGER_PROTOCOL = "omega-calibration-ledger/v0" as const;

/** The raw signals a single task contributes to the calibration ledger. */
export interface CalibrationInput {
  /** The task (instruction); truncated to 120 chars in the record. */
  readonly task: string;
  /** Did the loop CONCLUDE the task was done (the self/loop verdict)? */
  readonly selfVerified: boolean;
  /** Did at least one DECISIVE (executed/behavioral) check actually confirm it? */
  readonly strongVerified: boolean;
  /** Was a decisive check even EXPECTED for this spec? */
  readonly strongChecksExpected: boolean;
  /** Telemetry: the strong checks that passed (if any). */
  readonly decisiveKinds?: readonly string[];
  /** The last verdict's human-readable reason; truncated to 200 chars in the record. */
  readonly lastReason?: string;
  /** How many spec-stated example cases were extracted (extraction richness signal). */
  readonly examplesExtracted?: number;
}

/** A calibration record: the input plus the two derived calibration bits. */
export interface CalibrationRecord extends CalibrationInput {
  /** A true/executed signal existed for this task (= `strongVerified`). */
  readonly decisive: boolean;
  /** The calibration gap: the loop thought it was done but no decisive check confirmed it. */
  readonly miscalibrated: boolean;
}

/**
 * Build a calibration record from one task's signals. Pure: truncates `task` (120) and `lastReason` (200),
 * and derives `decisive` (a true/executed signal existed) and `miscalibrated` (self-verified yet undecisive).
 */
export function buildCalibrationRecord(input: CalibrationInput): CalibrationRecord {
  return {
    ...input,
    task: textStart(input.task, 120),
    ...(input.lastReason !== undefined ? { lastReason: textStart(input.lastReason, 200) } : {}),
    decisive: input.strongVerified,
    miscalibrated: input.selfVerified && !input.strongVerified,
  };
}
import { textStart } from "./society-text-cut.js";
