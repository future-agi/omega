/**
 * @module docs-mcp/tools/learning-step
 *
 * `learning_step`: the learning path one step at a time (see ../learn.mjs): the lesson, the
 * command the agent runs from the checkout root, the output it prints when it works, and the
 * test that proves it in CI. `completed: true` records the step as done in the progress file.
 */

import { learningPath, nextOpenStep, readProgress, writeProgress } from "../learn.mjs";
import { PROVENANCE, S } from "../schema.mjs";
import { citeLine, pageCanonical, ToolError } from "./_shared.mjs";

export const tool = {
  name: "learning_step",
  title: "Next step of the Omega learning path",
  description:
    "Teach Omega step by step. Returns one step of the learning path: the lesson (Markdown), a command to run from the Omega checkout root, the output it prints when it works, and the CI test that proves it. " +
    "Call with no arguments for the next unfinished step; with n for a given step; with n and completed: true after the command printed the expected output, to record progress and get the next step.",
  inputSchema: S.object({
    n: S.integer("The step number (1-based). Default: the first step not completed yet.", { minimum: 1 }),
    completed: S.boolean("Mark step n as done (requires n).")
  }),
  outputSchema: S.object(
    {
      page: S.string("The page the path comes from."),
      ...PROVENANCE,
      step: S.integer("This step's number."),
      total_steps: S.integer("Steps in the path."),
      title: S.string("The step's heading."),
      lesson: S.string("The step's text, as Markdown."),
      command: { type: ["string", "null"], description: "The command to run from the checkout root." },
      expected_output: { type: ["string", "null"], description: "What the command prints when it works." },
      verified_by: { type: ["string", "null"], description: "The test that runs the command in CI." },
      completed_steps: S.array(S.integer("A step number."), "Steps recorded as done."),
      next_step: { type: ["integer", "null"], description: "The next step not done yet, or null when the path is finished." },
      progress_file: S.string("Where progress is recorded.")
    },
    ["page", "doc-version", "canonical", "step", "total_steps", "title", "lesson", "command", "expected_output", "verified_by", "completed_steps", "next_step", "progress_file"]
  ),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(args, ctx) {
    const catalog = await ctx.catalog();
    const { page, steps } = await learningPath(catalog, ctx.repoRoot);
    if (args.completed !== undefined && args.n === undefined) throw new ToolError("Pass n with completed: true, the step you finished.");
    if (args.n !== undefined && args.n > steps.length) throw new ToolError(`The learning path has ${steps.length} steps; there is no step ${args.n}.`);
    const progress = readProgress(ctx.progressFile);
    if (progress.page !== page.slug) Object.assign(progress, { page: page.slug, steps: {} });
    const now = new Date().toISOString();
    let n = args.n ?? nextOpenStep(steps, progress) ?? steps.length;
    if (args.completed === true) {
      progress.steps[String(n)] = { ...progress.steps[String(n)], completed: now };
      n = nextOpenStep(steps, progress) ?? n;
    }
    const step = steps[n - 1];
    progress.steps[String(n)] = { ...progress.steps[String(n)], served: progress.steps[String(n)]?.served ?? now };
    progress["doc-version"] = catalog.docVersion;
    writeProgress(ctx.progressFile, progress);
    const completed = Object.entries(progress.steps).filter(([, value]) => value.completed).map(([key]) => Number(key)).sort((a, b) => a - b);
    const next = nextOpenStep(steps, progress);
    const canonical = pageCanonical(catalog, page, step.anchor);
    const text = [
      citeLine(catalog, canonical),
      `Step ${step.n} of ${steps.length}: ${step.title}${completed.length ? ` · done: ${completed.join(", ")}` : ""}`,
      "",
      step.lesson,
      "",
      step.command ? `Run from the Omega checkout root:\n    ${step.command}` : "This step has no command to run.",
      step.expected !== null ? `\nIt prints:\n${step.expected.split("\n").map((line) => `    ${line}`).join("\n")}` : "",
      step.verifiedBy ? `\nCI proves it with ${step.verifiedBy}.` : "",
      next === null ? "\nEvery step is done." : `\nWhen it prints that, call learning_step with { "n": ${step.n}, "completed": true }.`
    ].join("\n");
    return {
      structured: {
        page: page.slug,
        "doc-version": catalog.docVersion,
        canonical,
        step: step.n,
        total_steps: steps.length,
        title: step.title,
        lesson: step.lesson,
        command: step.command,
        expected_output: step.expected,
        verified_by: step.verifiedBy,
        completed_steps: completed,
        next_step: next,
        progress_file: ctx.progressFile
      },
      text
    };
  }
};
