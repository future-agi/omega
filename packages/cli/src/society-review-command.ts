/**
 * `omega society review [<run-id>]`: accept or reject the results of an `omega society run --member-copies` run, one
 * member at a time. In a terminal it opens the review queue; with `--accept`, `--reject` or `--accept-verified` it
 * decides at once, and without a terminal it prints the queue.
 *
 * Exit codes: 0 done (or nothing waits), 1 an accepted change could not be applied, 2 a usage error or no such review.
 */
import path from "node:path";
import {
  decideSocietyReview,
  listSocietyReviews,
  readSocietyReview,
  SocietyReviewError,
  verifiedSocietyReviewIds,
  type SocietyReview,
  type SocietyReviewChange,
  type SocietyReviewLocation,
  type SocietyReviewOutcome,
} from "@omega/core";
import { shownPath } from "./society/shown-path.js";

export const SOCIETY_REVIEW_FLAGS = Object.freeze({
  valueFlags: Object.freeze(["--accept", "--reject", "--copies-dir"]),
  booleanFlags: Object.freeze(["--accept-verified", "--json", "--help"]),
});

export const SOCIETY_REVIEW_HELP = [
  "omega society review [<run-id>] [--accept <result>]... [--reject <result>]... [--accept-verified] [--copies-dir <path>] [--json]",
  "",
  "  Reviews what the members of an omega society run --member-copies run changed, when its change card was not approved.",
  "  Results stand failed first, then unverified, then verified. In a terminal it opens the review queue; without one,",
  "  or with --json, it prints it. Without a run id it takes the newest run that waits.",
  "",
  "  An accepted result's files are applied to this directory, each in the version that member made. A version that builds",
  "  on a rejected member's is never applied, a file that an undecided member also changed waits, and one that changed here",
  "  since the run stays as it is. The queue shows where a symbolic link leads, and marks what is never applied: a link out",
  "  of this directory or into .git or .omega, and a name that some systems take for one of these.",
  "",
  "  --accept <result>     Accepts one result, by the id the queue shows. Can be given several times.",
  "  --reject <result>     Rejects one result; its files are never applied. Can be given several times.",
  "  --accept-verified     Accepts every verified result that is not decided yet, never a failed or unverified one.",
  "  --copies-dir <path>   Where the run made its copies, when it was started with --copies-dir.",
  "  --json                Prints the review, or what the decision did, as JSON.",
  "",
  "Exit codes:",
  "  0  — printed or decided, or nothing waits for a review",
  "  1  — an accepted change could not be applied",
  "  2  — usage error, or no such review",
].join("\n");

export interface SocietyReviewIo {
  readonly stdout: Pick<NodeJS.WriteStream, "write">;
  readonly stderr: Pick<NodeJS.WriteStream, "write">;
  readonly workspaceRoot?: string;
  /** Whether a person sits at a terminal that can show the queue. */
  readonly isTty?: boolean;
  /** Shows the queue and resolves once it is closed. Tests replace it. */
  readonly open?: (input: SocietyReviewScreenInput) => Promise<void>;
}

export interface SocietyReviewScreenInput {
  readonly review: SocietyReview;
  readonly decide: (
    accept: readonly string[],
    reject: readonly string[],
  ) => Promise<SocietyReviewOutcome>;
}

/** Every value of a flag that can be given several times. */
function valuesOf(args: readonly string[], flag: string): string[] {
  return args.flatMap((arg, index) => (arg === flag ? [args[index + 1]!] : []));
}

function runIdOf(args: readonly string[]): string | undefined {
  const values = new Set(SOCIETY_REVIEW_FLAGS.valueFlags);
  return args.find((arg, index) => !arg.startsWith("--") && !values.has(args[index - 1] ?? ""));
}

/** `args` come checked against {@link SOCIETY_REVIEW_FLAGS}. */
export async function runSocietyReviewSubcommand(
  args: readonly string[],
  io: SocietyReviewIo,
): Promise<number> {
  const workspaceRoot = path.resolve(io.workspaceRoot ?? process.cwd());
  const copiesDirectory = valuesOf(args, "--copies-dir").at(-1);
  const location: SocietyReviewLocation = {
    workspaceRoot,
    ...(copiesDirectory === undefined ? {} : { copiesDirectory }),
  };
  const json = args.includes("--json");
  const print = (value: unknown): void =>
    void io.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  try {
    const runId = runIdOf(args) ?? (await listSocietyReviews(location))[0]?.runId;
    if (runId === undefined) {
      if (json) print({ review: null });
      else io.stdout.write("No society run waits for a review here.\n");
      return 0;
    }
    const accept = valuesOf(args, "--accept"),
      reject = valuesOf(args, "--reject"),
      acceptVerified = args.includes("--accept-verified");
    if (accept.length + reject.length > 0 || acceptVerified) {
      const outcome = await decideSocietyReview(location, runId, {
        accept,
        reject,
        acceptVerified,
      });
      if (json) print(outcome);
      else io.stdout.write(`${describeOutcome(outcome, location)}\n`);
      return outcome.notApplied.length > 0 ? 1 : 0;
    }
    const review = await readSocietyReview(location, runId);
    const waits = review.entries.some((entry) => entry.decision === "pending");
    if (json) print({ review });
    else if (waits && (io.isTty ?? (process.stdin.isTTY === true && process.stdout.isTTY === true)))
      await (io.open ?? openScreen)({
        review,
        decide: (accepted, rejected) =>
          decideSocietyReview(location, runId, { accept: accepted, reject: rejected }),
      });
    else io.stdout.write(`${describeReview(review)}\n`);
    return 0;
  } catch (error) {
    if (!(error instanceof SocietyReviewError)) throw error;
    io.stderr.write(`omega society review: ${shownPath(error.message)}\n`);
    return error.code === "staged_copy_changed" ? 1 : 2;
  }
}

async function openScreen(input: SocietyReviewScreenInput): Promise<void> {
  const { loadWithProductionReact } = await import("./chat/tui/react-production-load.js");
  const { openSocietyReviewScreen } = await loadWithProductionReact(
    () => import("./chat/tui/society-review-screen.js"),
  );
  await openSocietyReviewScreen(input);
}

const CHANGE_MARK = { added: "+", changed: "~", deleted: "-" } as const;

/** A changed path on one line: where a symbolic link leads, and why it is never applied when it is not. */
export function describeChange({ path: name, linkTarget, refused }: SocietyReviewChange): string {
  const link = linkTarget === undefined ? "" : ` -> ${shownPath(linkTarget)}`;
  return `${shownPath(name)}${link}${refused === undefined ? "" : ` (never applied: ${refused})`}`;
}

export function describeReview(review: SocietyReview): string {
  const verified = verifiedSocietyReviewIds(review).length;
  return [
    `Review of society run ${review.runId}: ${review.entries.length} result${review.entries.length === 1 ? "" : "s"}, ${verified} verified and not decided`,
    ...review.entries.flatMap((entry) => [
      `  ${entry.verdict.padEnd(10)} ${shownPath(entry.id)} · ${shownPath(entry.memberId)} · ${entry.decision}`,
      `             ${entry.rollup}`,
      ...entry.changes.map(
        (change) => `             ${CHANGE_MARK[change.change]} ${describeChange(change)}`,
      ),
    ]),
  ].join("\n");
}

/** What a decision did, for a person. */
export function describeOutcome(
  outcome: SocietyReviewOutcome,
  location?: SocietyReviewLocation,
): string {
  const files = (count: number): string => `${count} file${count === 1 ? "" : "s"}`;
  const list = (paths: readonly string[]): string => paths.map(shownPath).join(", ");
  const pending = outcome.review.entries.filter((entry) => entry.decision === "pending").length;
  return [
    `Applied ${files(outcome.applied.length)}${location === undefined ? "" : ` to ${location.workspaceRoot}`}${outcome.applied.length === 0 ? "" : `: ${list(outcome.applied)}`}.`,
    ...(outcome.waiting.length > 0
      ? [`Waiting, because somebody not decided yet changed them too: ${list(outcome.waiting)}.`]
      : []),
    ...(outcome.withheld.length > 0
      ? [
          `Not applied in an accepted version, because it builds on a rejected one: ${list(outcome.withheld)}.`,
        ]
      : []),
    ...outcome.notApplied.map(
      (failure) => `Not applied: ${shownPath(failure.path)} (${shownPath(failure.reason)}).`,
    ),
    pending > 0
      ? `${pending} result${pending === 1 ? " is" : "s are"} not decided yet.`
      : outcome.kept
        ? "Every result is decided. The run's folder is kept, because it holds work that was not applied."
        : "Every result is accepted and applied, so the run's folder was removed.",
  ].join("\n");
}
